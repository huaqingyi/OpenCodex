use crate::error::{err, Error, Result};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex as SyncMutex,
    },
    time::Duration,
};
use tokio::{
    sync::{broadcast, mpsc, oneshot, watch, Mutex},
    time::timeout,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
};

type Pending = SyncMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>;

// 临界区只操作映射，不做异步等待。外层请求被取消也要立即移除响应槽。
struct Request<'a>(&'a Pending, u64);
impl Drop for Request<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(&self.1);
    }
}

#[derive(Serialize)]
struct Command<'a> {
    id: u64,
    method: &'a str,
    params: &'a Value,
}

#[derive(Clone)]
pub struct Cdp {
    tx: mpsc::Sender<Message>,
    stop: watch::Sender<()>,
    pending: Arc<Pending>,
    sequence: Arc<AtomicU64>,
    pub events: broadcast::Sender<Arc<Value>>,
    pub contexts: Arc<Mutex<HashMap<i64, Value>>>,
    pub scripts: Arc<Mutex<Vec<(i64, String)>>>,
}

impl Cdp {
    pub async fn connect(url: &str) -> Result<Self> {
        let c = Self::open(url, true).await?;
        c.call("Runtime.enable", json!({})).await?;
        Ok(c)
    }

    pub async fn page(url: &str) -> Result<Self> {
        // 预览只使用请求与应答，无须订阅页面的控制台、脚本和上下文事件。
        Self::open(url, false).await
    }

    async fn open(url: &str, renderer: bool) -> Result<Self> {
        let config = WebSocketConfig::default().max_frame_size(Some(64 * 1024 * 1024));
        let (ws, _) = connect_async_with_config(url, Some(config), false)
            .await
            .map_err(err)?;
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = mpsc::channel(if renderer { 256 } else { 8 });
        let (events, _) = broadcast::channel(if renderer { 4096 } else { 1 });
        let (stop, mut stopped) = watch::channel(());
        let pending = Arc::new(Pending::default());
        let contexts = Arc::new(Mutex::new(HashMap::new()));
        let scripts = Arc::new(Mutex::new(Vec::new()));
        let c = Self {
            tx,
            stop,
            sequence: Arc::new(AtomicU64::new(0)),
            pending: pending.clone(),
            events: events.clone(),
            contexts: contexts.clone(),
            scripts: scripts.clone(),
        };
        // 读写任务不持有任何控制端句柄。最后一个调用者释放、初始化取消、任一方向
        // 断线或主动关闭时同时结束两侧，不能让等待中的读取和写入互相保活。
        tokio::spawn(async move {
            let read = async {
                while let Some(frame) = stream.next().await {
                    let m = match frame {
                        Ok(Message::Close(_)) => break,
                        Ok(m) => m,
                        Err(error) => {
                            eprintln!("OpenCodex CDP read: {error}");
                            break;
                        }
                    };
                    let Ok(text) = m.to_text() else { continue };
                    let Ok(mut v) = serde_json::from_str::<Value>(text) else {
                        continue;
                    };
                    if let Some(id) = v["id"].as_u64() {
                        let ch = pending.lock().unwrap().remove(&id);
                        if let Some(ch) = ch {
                            let result = if v.get("error").is_some() {
                                Err(err(&v["error"]))
                            } else {
                                Ok(v.get_mut("result").map(Value::take).unwrap_or_default())
                            };
                            let _ = ch.send(result);
                        }
                        continue;
                    }
                    if !renderer {
                        continue;
                    }
                    match v["method"].as_str().unwrap_or("") {
                        "Runtime.executionContextCreated" => {
                            if let Some(id) = v["params"]["context"]["id"].as_i64() {
                                contexts
                                    .lock()
                                    .await
                                    .insert(id, v["params"]["context"].take());
                            }
                            continue;
                        }
                        "Runtime.executionContextDestroyed" => {
                            contexts
                                .lock()
                                .await
                                .remove(&v["params"]["executionContextId"].as_i64().unwrap_or(0));
                            continue;
                        }
                        "Runtime.executionContextsCleared" => contexts.lock().await.clear(),
                        "Debugger.scriptParsed" => {
                            // 发现阶段只消费这两个字段，避免保留脚本源映射和堆栈。
                            let p = &v["params"];
                            if let (Some(ctx), Some(id)) =
                                (p["executionContextId"].as_i64(), p["scriptId"].as_str())
                            {
                                scripts.lock().await.push((ctx, id.to_owned()));
                            }
                            continue;
                        }
                        "Runtime.bindingCalled" => {}
                        _ => continue,
                    }
                    if events.receiver_count() != 0 {
                        let _ = events.send(Arc::new(v));
                    }
                }
            };
            let write = async {
                while let Some(frame) = rx.recv().await {
                    if sink.send(frame).await.is_err() {
                        break;
                    }
                }
            };
            tokio::select! {
                _=stopped.changed()=>{},
                _=read=>{},
                _=write=>{},
            }
            // 先关闭入口，再唤醒等待者，最后限时完成关闭握手。
            drop(rx);
            for (_, ch) in std::mem::take(&mut *pending.lock().unwrap()) {
                let _ = ch.send(Err(Error::message("cdp.errors.disconnected")));
            }
            let _ = events.send(Arc::new(json!({"method":"closed"})));
            let _ = timeout(Duration::from_secs(1), sink.close()).await;
        });
        Ok(c)
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let permit = timeout(Duration::from_secs(5), self.tx.reserve())
            .await
            .map_err(|_| Error::message("cdp.errors.requestTimeout"))?
            .map_err(|_| Error::message("cdp.errors.closed"))?;
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        // 直接序列化借用的参数，大型快照只构造一次协议字符串。
        let wire = serde_json::to_string(&Command {
            id,
            method,
            params: &params,
        })
        .map_err(err)?;
        drop(params);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if self.tx.is_closed() {
                return Err(Error::message("cdp.errors.closed"));
            }
            pending.insert(id, tx);
        }
        let _request = Request(&self.pending, id);
        permit.send(Message::Text(wire.into()));
        timeout(Duration::from_secs(30), rx)
            .await
            .map_err(|_| Error::message("cdp.errors.requestTimeout"))?
            .map_err(err)?
    }
    pub async fn eval(&self, expression: String, context: i64) -> Result<Value> {
        value(self.call("Runtime.evaluate",json!({"expression":expression,"contextId":context,"awaitPromise":true,"returnByValue":true})).await?)
    }
    pub fn close(&self) {
        // 停止信号独立于有界写队列，重复调用无需额外任务。
        let _ = self.stop.send(());
    }
}
pub fn value(mut v: Value) -> Result<Value> {
    if v.get("exceptionDetails").is_some() {
        return Err(err(&v["exceptionDetails"]));
    }
    // 消费响应所有权，不深拷贝资源正文或同步快照。
    Ok(v.get_mut("result")
        .and_then(|r| r.get_mut("value"))
        .map(Value::take)
        .unwrap_or_default())
}
pub fn wrapper(source: &str) -> Option<Value> {
    let re = regex::Regex::new(r"^\s*\(\s*function(?:\s+\w+)?\s*\(([^)]*)\)\s*\{").ok()?;
    let m = re.captures(source)?;
    let names: Vec<_> = m[1].split(',').map(str::trim).collect();
    if !["module", "exports", "require", "process"]
        .iter()
        .all(|x| names.contains(x))
    {
        return None;
    }
    let ident = regex::Regex::new(r"^[\w$]+$").ok()?;
    if !names.iter().all(|x| ident.is_match(x)) {
        return None;
    }
    Some(json!({"source":source,"names":names}))
}
#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    // 对端故意不回复，取消初始化后也必须能观测到关闭，不能留下自持有的收发任务。
    #[tokio::test]
    async fn aborted_initialization_closes_the_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let connect = tokio::spawn(async move { Cdp::connect(&url).await });
        let mut ws = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        let first = ws.next().await.unwrap().unwrap();
        assert!(first.to_text().unwrap().contains("Runtime.enable"));
        connect.abort();
        let _ = connect.await;
        assert!(matches!(
            timeout(Duration::from_secs(2), ws.next()).await.unwrap(),
            Some(Ok(Message::Close(_))) | None
        ));
    }

    #[tokio::test]
    async fn cancellation_and_remote_disconnect_release_pending_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let connect = tokio::spawn(async move { Cdp::page(&url).await.unwrap() });
        let mut ws = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        let c = connect.await.unwrap();
        let start = || {
            let c = c.clone();
            tokio::spawn(async move { c.call("Page.captureScreenshot", json!({})).await })
        };
        let request = start();
        assert!(ws
            .next()
            .await
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap()
            .contains("Page.captureScreenshot"));
        request.abort();
        let _ = request.await;
        assert!(c.pending.lock().unwrap().is_empty());
        let request = start();
        ws.next().await.unwrap().unwrap();
        ws.close(None).await.unwrap();
        assert!(timeout(Duration::from_secs(2), request)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        assert!(c.pending.lock().unwrap().is_empty());
        c.close();
        c.close();
        assert!(c.call("Runtime.evaluate", json!({})).await.is_err());
    }
    #[test]
    fn preload_capabilities() {
        assert!(wrapper("(function(require,process,module,exports){})").is_some());
        assert!(wrapper("function arbitrary(){}").is_none());
    }
}
