//! 迁移既有网关用例，继续覆盖认证、顺序、资源和实例隔离。
use super::http::asset_response;
use super::http::origin;
use super::*;
use crate::{
    assets::{Asset, Policy},
    auth::token,
};
use axum::http::HeaderMap;
use futures_util::{SinkExt, StreamExt};
#[tokio::test]
async fn validates_cached_representation() {
    let mut headers = HeaderMap::new();
    let resource =
        |data: &'static str| Asset::new(200, "text/css".into(), data.into(), Policy::Revalidate);
    let first = crate::encoding::negotiate(
        asset_response(resource("a"), Policy::Revalidate),
        &headers,
        false,
    )
    .await;
    assert_eq!(first.headers()["cache-control"], "private, no-cache");
    headers.insert("if-none-match", first.headers()["etag"].clone());
    assert_eq!(
        crate::encoding::negotiate(
            asset_response(resource("a"), Policy::Revalidate),
            &headers,
            false
        )
        .await
        .status(),
        304
    );
    assert_eq!(
        crate::encoding::negotiate(
            asset_response(resource("b"), Policy::Revalidate),
            &headers,
            false
        )
        .await
        .status(),
        200
    );
}
#[test]
fn validates_same_origin() {
    let mut h = HeaderMap::new();
    h.insert("host", "127.0.0.1:19448".parse().unwrap());
    h.insert("origin", "http://127.0.0.1:19448".parse().unwrap());
    assert!(origin(&h));
    h.insert("origin", "https://evil.test".parse().unwrap());
    assert!(!origin(&h));
}
#[cfg(test)]
mod integration {
    use super::*;
    use crate::config::Store;
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as WsMessage};
    async fn setup() -> (PathBuf, Config, Running, String) {
        let root = std::env::temp_dir().join(format!("oc-rust-{}", token()));
        let mut store = Store::load(root.clone()).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        store.config.port = listener.local_addr().unwrap().port();
        drop(listener);
        store.config.instances[0].web_port = store.config.port;
        store.config.password_hash = crate::config::password_hash("test-rust-password").unwrap();
        let base = format!("http://127.0.0.1:{}", store.config.port);
        let running = Gateway::start(
            root.clone(),
            store.config.clone(),
            store.instance(crate::config::DEFAULT_INSTANCE_ID).unwrap(),
            true,
            Prices::new(root.clone(), false),
        )
        .await
        .unwrap();
        (root, store.config, running, base)
    }
    async fn login(base: &str) -> String {
        let response = reqwest::Client::new()
            .post(format!("{base}/oc/login"))
            .header("Origin", base)
            .json(&json!({"password":"test-rust-password"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        response.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .into()
    }
    type Socket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn connect(base: &str, cookie: &str, client_query: &str) -> Socket {
        let mut request = format!(
            "{}/oc/events?client={client_query}",
            base.replace("http:", "ws:")
        )
        .into_client_request()
        .unwrap();
        request
            .headers_mut()
            .insert("origin", base.parse().unwrap());
        request
            .headers_mut()
            .insert("cookie", cookie.parse().unwrap());
        tokio_tungstenite::connect_async(request).await.unwrap().0
    }
    async fn socket(base: &str, cookie: &str, id: &str) -> Socket {
        let mut ws = connect(base, cookie, id).await;
        ws.next().await.unwrap().unwrap();
        ws.next().await.unwrap().unwrap(); // 初始调度记录快照
        ws
    }
    async fn next_data(ws: &mut Socket) -> WsMessage {
        loop {
            let message = ws.next().await.unwrap().unwrap();
            if let WsMessage::Ping(data) = message {
                ws.send(WsMessage::Pong(data)).await.unwrap();
            } else {
                return message;
            }
        }
    }
    // 独立图像通道必须由同源、已登录并且持有主连接的页面打开。
    #[tokio::test]
    async fn browser_requires_live_client_and_matching_login() {
        let (root, _, running, base) = setup().await;
        let cookie = login(&base).await;
        let other = login(&base).await;
        let id = uuid::Uuid::new_v4().to_string();
        let request = |origin: &str, auth: &str| {
            let mut req = format!("{}/oc/browser?client={id}", base.replace("http:", "ws:"))
                .into_client_request()
                .unwrap();
            req.headers_mut().insert("origin", origin.parse().unwrap());
            req.headers_mut().insert("cookie", auth.parse().unwrap());
            tokio_tungstenite::connect_async(req)
        };
        assert!(request(&base, &cookie).await.is_err());
        let mut main = socket(&base, &cookie, &id).await;
        assert!(request(&base, &other).await.is_err());
        assert!(request(&base, "").await.is_err());
        assert!(request("https://example.invalid", &cookie).await.is_err());
        let (mut view, _) = request(&base, &cookie).await.unwrap();
        view.close(None).await.unwrap();
        running.gateway.settings.write().await["enhancements"]["browserPreview"] = json!(false);
        assert!(request(&base, &cookie).await.is_err());
        main.close(None).await.unwrap();
        running.stop().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn foreground_probe_does_not_advance_replay_or_ack() {
        let (root, _, running, base) = setup().await;
        let cookie = login(&base).await;
        let id = uuid::Uuid::new_v4();
        let mut ws = connect(&base, &cookie, &format!("{id}&resume=0")).await;
        let ready: Value =
            serde_json::from_str(&next_data(&mut ws).await.into_text().unwrap()).unwrap();
        assert_eq!(ready["probe"], true);
        let generation = ready["generation"].as_str().unwrap();
        next_data(&mut ws).await;
        let routes = next_data(&mut ws).await;
        // 唤醒探测不应该让客户端丢掉之前未确认的路由快照。
        ws.send(WsMessage::Text(r#"{"op":"probe"}"#.into()))
            .await
            .unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(3), next_data(&mut ws))
            .await
            .unwrap();
        assert_eq!(reply.into_text().unwrap().as_str(), r#"{"op":"alive"}"#);
        let mut resumed = connect(
            &base,
            &cookie,
            &format!("{id}&resume=1&generation={generation}"),
        )
        .await;
        let hello: Value =
            serde_json::from_str(&next_data(&mut resumed).await.into_text().unwrap()).unwrap();
        assert_eq!(hello["ack"], 0);
        assert_eq!(hello["generation"], generation);
        assert_eq!(next_data(&mut resumed).await, routes);
        let settings: Value =
            serde_json::from_str(&next_data(&mut resumed).await.into_text().unwrap()).unwrap();
        assert_eq!(settings["seq"], 3);
        assert_eq!(settings["value"]["op"], "settings");
        resumed.close(None).await.unwrap();
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    // 模拟手机发起任务后断线，重连时旧帧重复到达，随后继续发起下一条任务。
    // 夹具只回显本地内容，使用真实连接核实两条请求各自只发给宿主一次。
    #[tokio::test]
    async fn reconnect_forwards_each_chat_submission_once() {
        let (root, _, running, base) = setup().await;
        let cookie = login(&base).await;
        let id = uuid::Uuid::new_v4();
        let mut ws = connect(&base, &cookie, &format!("{id}&resume=0")).await;
        let hello: Value =
            serde_json::from_str(&next_data(&mut ws).await.into_text().unwrap()).unwrap();
        let generation = hello["generation"].as_str().unwrap();
        next_data(&mut ws).await;
        next_data(&mut ws).await;
        let frame = |seq, ack| {
            WsMessage::Text(json!({
                "op":"ipc", "method":"invoke","id":seq, "channel":"codex_desktop:message-from-view",
                "seq":seq, "ack":ack, "body":{"method":"turn/start", "params":{"threadId":id,"input":[{"type":"text","text":format!("sample {seq}")}]}}
            }).to_string().into())
        };
        ws.send(frame(1, 2)).await.unwrap();
        let ack: Value =
            serde_json::from_str(&next_data(&mut ws).await.into_text().unwrap()).unwrap();
        assert_eq!(ack["ack"], 1);
        drop(ws);
        let mut back = connect(
            &base,
            &cookie,
            &format!("{id}&resume=2&generation={generation}"),
        )
        .await;
        let hello: Value =
            serde_json::from_str(&next_data(&mut back).await.into_text().unwrap()).unwrap();
        assert_eq!(hello["generation"], generation);
        assert_eq!(hello["ack"], 1);
        let first: Value =
            serde_json::from_str(&next_data(&mut back).await.into_text().unwrap()).unwrap();
        assert_eq!(first["value"]["id"], 1);
        back.send(frame(1, 3)).await.unwrap();
        back.send(frame(2, 3)).await.unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(4), async {
            loop {
                let packet: Value =
                    serde_json::from_str(&next_data(&mut back).await.into_text().unwrap()).unwrap();
                // 恢复时还会同步设置和路由，只有交给宿主的调用会带有 reply。
                if packet["op"] == "frame" && packet["value"]["op"] == "reply" {
                    break packet;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(reply["value"]["id"], 2);
        let sent: Vec<_> = running
            .gateway
            .received
            .lock()
            .await
            .iter()
            .filter(|v| v["op"] == "ipc")
            .map(|v| v["body"]["params"]["input"][0]["text"].clone())
            .collect();
        assert_eq!(sent, vec![json!("sample 1"), json!("sample 2")]);
        back.close(None).await.unwrap();
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    // 从批次中间恢复时，旧客户端仍能按原序号收到未确认的单条消息。
    #[tokio::test]
    async fn frame_batch_resumes_at_individual_sequence() {
        use std::io::Read;
        let (root, _, running, base) = setup().await;
        let cookie = login(&base).await;
        let id = uuid::Uuid::new_v4();
        let mut ws = connect(
            &base,
            &cookie,
            &format!("{id}&resume=0&codec=gzip1&frames=1"),
        )
        .await;
        let ready: Value =
            serde_json::from_str(&next_data(&mut ws).await.into_text().unwrap()).unwrap();
        assert_eq!(ready["frameBatch"], true);
        let generation = ready["generation"].as_str().unwrap();
        let batch: Value = match next_data(&mut ws).await {
            WsMessage::Text(text) => serde_json::from_str(&text).unwrap(),
            WsMessage::Binary(data) => {
                let mut text = String::new();
                flate2::read::GzDecoder::new(&data[..])
                    .read_to_string(&mut text)
                    .unwrap();
                serde_json::from_str(&text).unwrap()
            }
            _ => panic!("expected frame batch"),
        };
        assert_eq!(batch["op"], "frames");
        assert_eq!(batch["items"][0]["seq"], 1);
        assert_eq!(batch["items"][1]["seq"], 2);
        let mut resumed = connect(
            &base,
            &cookie,
            &format!("{id}&resume=1&generation={generation}"),
        )
        .await;
        let hello: Value =
            serde_json::from_str(&next_data(&mut resumed).await.into_text().unwrap()).unwrap();
        assert!(hello.get("frameBatch").is_none());
        let replay: Value =
            serde_json::from_str(&next_data(&mut resumed).await.into_text().unwrap()).unwrap();
        assert_eq!(replay, batch["items"][1]);
        resumed.close(None).await.unwrap();
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn gzip_round_trip_and_plain_replay() {
        use std::io::Read;
        let (root, _, running, base) = setup().await;
        let cookie = login(&base).await;
        let id = uuid::Uuid::new_v4();
        let mut ws = connect(&base, &cookie, &format!("{id}&resume=0&codec=gzip1")).await;
        let hello = next_data(&mut ws).await.into_text().unwrap();
        let hello: Value = serde_json::from_str(&hello).unwrap();
        assert_eq!(hello["codec"], "gzip1");
        let generation = hello["generation"].as_str().unwrap();
        // 首次连接接收设置和路由快照，后续请求只确认这两条消息
        next_data(&mut ws).await;
        next_data(&mut ws).await;
        let body = "会话内容".repeat(1024);
        let request = json!({"op":"ipc","id":7,"method":"invoke","seq":1,"ack":2,"body":body});
        let packed = crate::encoding::gzip_if_smaller(request.to_string().as_bytes()).unwrap();
        ws.send(WsMessage::Binary(packed)).await.unwrap();
        let ack = next_data(&mut ws).await.into_text().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&ack).unwrap(),
            json!({"op":"ack","ack":1})
        );
        let WsMessage::Binary(data) = next_data(&mut ws).await else {
            panic!("expected a compressed reply");
        };
        let mut reply = String::new();
        flate2::read::GzDecoder::new(&data[..])
            .read_to_string(&mut reply)
            .unwrap();
        let frame: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(frame["value"]["value"], body);
        assert_eq!(frame["seq"], 3);

        // 损坏的消息不能推进确认序号，也不能改变重放队列的原始 JSON
        ws.send(WsMessage::Binary(vec![1, 2, 3].into()))
            .await
            .unwrap();
        let WsMessage::Close(Some(close)) = next_data(&mut ws).await else {
            panic!("expected close after corrupt gzip");
        };
        assert_eq!(u16::from(close.code), 1007);
        let mut resumed = connect(
            &base,
            &cookie,
            &format!("{id}&resume=2&generation={generation}"),
        )
        .await;
        let ready = next_data(&mut resumed).await.into_text().unwrap();
        let ready: Value = serde_json::from_str(&ready).unwrap();
        assert!(ready.get("codec").is_none());
        assert_eq!(ready["ack"], 1);
        assert_eq!(ready["generation"], generation);
        let WsMessage::Text(replay) = next_data(&mut resumed).await else {
            panic!("expected plain text replay");
        };
        assert_eq!(replay.as_str(), reply);
        resumed.close(None).await.unwrap();
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn malformed_json_in_gzip_requests_plain_replay() {
        let (root, _, running, base) = setup().await;
        let cookie = login(&base).await;
        let id = uuid::Uuid::new_v4();
        let mut ws = connect(&base, &cookie, &format!("{id}&resume=0&codec=gzip1")).await;
        // 跳过握手、设置和路由快照，发送 gzip 校验正确但 JSON 无效的消息
        for _ in 0..3 {
            next_data(&mut ws).await;
        }
        let packed = crate::encoding::gzip_if_smaller(&[b'x'; 1024]).unwrap();
        ws.send(WsMessage::Binary(packed)).await.unwrap();
        let result =
            tokio::time::timeout(std::time::Duration::from_secs(3), next_data(&mut ws)).await;
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
        let WsMessage::Close(Some(close)) = result.unwrap() else {
            panic!("expected protocol fallback");
        };
        assert_eq!(u16::from(close.code), 1007);
    }

    #[tokio::test]
    async fn route_records_sync_across_clients_and_reconnect() {
        let (root, _, running, base) = setup().await;
        let cookie = login(&base).await;
        let mut first = socket(&base, &cookie, &uuid::Uuid::new_v4().to_string()).await;
        let mut second = socket(&base, &cookie, &uuid::Uuid::new_v4().to_string()).await;
        let record = json!({"hostId":"local","threadId":"shared-chat","turnId":"shared-turn","model":"actual-model","effort":"low","source":"model"});
        first
            .send(WsMessage::Text(
                json!({"op":"route","value":record}).to_string().into(),
            ))
            .await
            .unwrap();
        for peer in [&mut first, &mut second] {
            let message = tokio::time::timeout(std::time::Duration::from_secs(3), next_data(peer))
                .await
                .unwrap();
            let value: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            assert_eq!(value, json!({"op":"route","value":record}));
        }
        // 本地 CDP 事件也经过同一广播路径，重复记录按轮次合并。
        running
            .gateway
            .attachment
            .frames
            .send(Arc::new(json!({"op":"route","value":record})))
            .unwrap();
        // 以真实更正作为有序屏障。重复记录不能产生额外广播，更正必须送达并可恢复。
        let mut record = record;
        record["effort"] = json!("high");
        running
            .gateway
            .attachment
            .frames
            .send(Arc::new(json!({"op":"route","value":record})))
            .unwrap();
        let change =
            tokio::time::timeout(std::time::Duration::from_secs(3), next_data(&mut second))
                .await
                .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(change.to_text().unwrap()).unwrap(),
            json!({"op":"route","value":record})
        );
        assert_eq!(running.gateway.routes.lock().await.len(), 1);
        let mut reconnected = connect(&base, &cookie, &uuid::Uuid::new_v4().to_string()).await;
        reconnected.next().await.unwrap().unwrap();
        let snapshot = next_data(&mut reconnected).await;
        let value: Value = serde_json::from_str(snapshot.to_text().unwrap()).unwrap();
        assert_eq!(value, json!({"op":"routes","value":[record]}));
        first.close(None).await.unwrap();
        second.close(None).await.unwrap();
        reconnected.close(None).await.unwrap();
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
    // 动态配置不下发完整价格表，静态快照必须满足登录、版本和开关三项条件。
    #[tokio::test]
    async fn startup_assets_require_login_and_current_snapshot() {
        let (root, _, running, base) = setup().await;
        let g = &running.gateway;
        g.prices.set_enabled(true);
        g.settings.write().await["enhancements"]["tokenUsage"] = json!(true);
        let settings = g.web_settings().await;
        let version = settings["tokenPriceVersion"].as_str().unwrap();
        assert!(settings.get("tokenPrices").is_none());
        let price = format!("{base}/oc/prices/{version}");
        let http = reqwest::Client::new();
        let cookie = login(&base).await;
        for url in [
            &price,
            &format!("{base}{}", bootstrap::STARTUP.path),
            &format!("{base}{}", bootstrap::BROWSER.path),
        ] {
            assert_eq!(http.get(url).send().await.unwrap().status(), 401);
            let res = http
                .get(url)
                .header("cookie", &cookie)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), 200);
            assert_eq!(
                res.headers()["cache-control"],
                "private, max-age=31536000, immutable"
            );
            let tag = res.headers()["etag"].clone();
            if url == &price {
                assert_eq!(res.headers()["content-type"], "application/json");
                let bytes = res.bytes().await.unwrap();
                assert_eq!(crate::assets::fingerprint(&bytes), version);
            }
            let again = http
                .get(url)
                .header("cookie", &cookie)
                .header("if-none-match", tag)
                .send()
                .await
                .unwrap();
            assert_eq!(again.status(), 304);
        }
        let bootstrap = http
            .get(format!("{base}/oc/bootstrap.js"))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(bootstrap.headers()["cache-control"], "no-store");
        assert!(!bootstrap.text().await.unwrap().contains("tokenPrices"));
        assert_eq!(
            http.get(format!("{price}0"))
                .header("cookie", &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        g.settings.write().await["enhancements"]["tokenUsage"] = json!(false);
        assert_eq!(
            http.get(&price)
                .header("cookie", &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    // 阅读页使用独立 HTTP 认证，无需创建具备写入能力的网页连接。
    #[tokio::test]
    async fn history_requires_auth_origin_and_enabled_feature() {
        let (root, _, running, base) = setup().await;
        let http = reqwest::Client::new();
        let url = format!("{base}/oc/history");
        let read = format!("{url}/read");
        let page = http.get(&url).send().await.unwrap().text().await.unwrap();
        assert!(page.contains("id=\"login\""));
        assert!(!page.contains("history.js"));
        assert_eq!(
            http.get(format!("{url}.js")).send().await.unwrap().status(),
            401
        );
        assert_eq!(
            http.post(&read)
                .header("origin", &base)
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        let cookie = login(&base).await;
        let get_page = || http.get(&url).header("cookie", &cookie);
        let post = || http.post(&read).header("cookie", &cookie);
        let page = get_page().send().await.unwrap();
        assert_eq!(page.headers()["cache-control"], "no-store");
        assert!(page.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("frame-ancestors 'none'"));
        let html = page.text().await.unwrap();
        assert!(html.contains("/oc/history.js") && !html.contains("{{"));
        // 旧阅读页也不能再通过网关主动退订桌面会话。
        let release = format!("{url}/release-idle");
        let rejected = http
            .post(&release)
            .header("origin", &base)
            .header("cookie", &cookie)
            .json(&json!({"threadId": uuid::Uuid::new_v4()}))
            .send()
            .await
            .unwrap();
        assert!(rejected.status().is_client_error());
        assert_eq!(post().json(&json!({})).send().await.unwrap().status(), 403);
        assert_eq!(
            post()
                .header("origin", &base)
                .json(&json!({"port":1}))
                .send()
                .await
                .unwrap()
                .status(),
            400
        );
        // 测试实例没有附着真实桌面，返回明确的暂不可用提示。
        assert_eq!(
            post()
                .header("origin", &base)
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .status(),
            503
        );
        running.gateway.settings.write().await["enhancements"]["historyReader"] = json!(false);
        assert_eq!(get_page().send().await.unwrap().status(), 403);
        assert_eq!(
            post()
                .header("origin", &base)
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert!(running.gateway.received.lock().await.is_empty());
        running.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
    #[tokio::test]
    async fn auth_files_logout_and_instance_switch() {
        let (root, config, running, base) = setup().await;
        let http = reqwest::Client::new();
        assert_eq!(
            http.get(format!("{base}/oc/settings"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        let a = login(&base).await;
        let b = login(&base).await;
        let id = uuid::Uuid::new_v4().to_string();
        let mut ws = socket(&base, &a, &id).await;
        let body = json!({"op":"ipc","method":"invoke","channel":"future-channel","id":8,"client":"forged","body":{"value":42,"table":[]}});
        ws.send(WsMessage::Text(body.to_string().into()))
            .await
            .unwrap();
        let reply = next_data(&mut ws).await.into_text().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&reply).unwrap()["value"]["value"],
            42
        );
        // Cap'n Web 的 push 必须先于 pull，不能把端口帧分派到无序并发任务。
        for seq in 0..100 {
            ws.send(WsMessage::Text(
                json!({"op":"port","key":"web:1","seq":seq,"client":"forged","body":empty()})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        }
        ws.send(WsMessage::Text(body.to_string().into()))
            .await
            .unwrap();
        next_data(&mut ws).await;
        let seen = running.gateway.received.lock().await;
        let ports: Vec<_> = seen.iter().filter(|f| f["op"] == "port").collect();
        assert_eq!(ports.len(), 100);
        for (seq, frame) in ports.iter().enumerate() {
            assert_eq!(frame["seq"], seq);
            assert_eq!(frame["client"], id);
        }
        drop(seen);
        let upload = http
            .post(format!(
                "{base}/oc/files/upload?client={id}&name=sample.txt"
            ))
            .header("Origin", &base)
            .header("Cookie", &a)
            .body("test binary payload")
            .send()
            .await
            .unwrap();
        assert_eq!(upload.status(), 200);
        let file: Value = upload.json().await.unwrap();
        let ticket: Value = http
            .post(format!("{base}/oc/files/download?client={id}"))
            .header("Origin", &base)
            .header("Cookie", &a)
            .json(&json!({"path":file["fsPath"]}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        // 下载详情与宿主文件元数据一致。
        let actual = std::fs::canonicalize(file["fsPath"].as_str().unwrap()).unwrap();
        let metadata = std::fs::metadata(&actual).unwrap();
        assert_eq!(ticket["path"], json!(dunce::simplified(&actual)));
        assert_eq!(ticket["size"], "test binary payload".len());
        assert_eq!(
            ticket["modifiedAt"],
            metadata
                .modified()
                .unwrap()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64
        );
        // 文件菜单复用票据接口；其他认证会话无法读取此下载链接。
        assert_eq!(
            http.get(format!("{}{}", base, ticket["href"].as_str().unwrap()))
                .header("Cookie", &b)
                .send()
                .await
                .unwrap()
                .status(),
            410
        );
        // 无活动网页身份、远程主机与目录请求均不产生下载票据。
        for (client, body) in [
            (
                uuid::Uuid::new_v4().to_string(),
                json!({"path":file["fsPath"],"hostId":"local"}),
            ),
            (
                id.clone(),
                json!({"path":file["fsPath"],"hostId":"ssh:remote"}),
            ),
            (id.clone(), json!({"path":root,"hostId":"local"})),
        ] {
            let rejected = http
                .post(format!("{base}/oc/files/download?client={client}"))
                .header("Origin", &base)
                .header("Cookie", &a)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert!(!rejected.status().is_success());
        }
        assert_eq!(
            http.get(format!("{}{}", base, ticket["href"].as_str().unwrap()))
                .header("Cookie", &a)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "test binary payload"
        );
        let response = http
            .post(format!("{base}/oc/logout"))
            .header("Origin", &base)
            .header("Cookie", &a)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert!(matches!(next_data(&mut ws).await, WsMessage::Close(_)));
        assert_eq!(
            http.get(format!("{base}/oc/settings"))
                .header("Cookie", &a)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            http.get(format!("{base}/oc/settings"))
                .header("Cookie", &b)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        running.stop().await;
        let i = Instance {
            id: "other".into(),
            name: "other".into(),
            description: String::new(),
            kind: "custom".into(),
            port: 19336,
            web_port: config.instances[0].web_port,
            access_password: None,
            lan: false,
            lan_address: None,
            private_access: Default::default(),
            executable: String::new(),
            profile: "/tmp/fixture-profile".into(),
            home: "/tmp/fixture-home".into(),
        };
        let second = Gateway::start(
            root.clone(),
            config,
            i,
            true,
            Prices::new(root.clone(), false),
        )
        .await
        .unwrap();
        assert_eq!(
            http.get(format!("{base}/oc/settings"))
                .header("Cookie", &b)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        second.stop().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}

#[test]
fn home_and_chat_keep_native_document_and_preload_order() {
    let html = r#"<html><head><meta name="codex-primary-runtime-preload" content="/assets/async/42.123456abcd.js"></head><body><div id="root"><div class="startup-loader"></div></div><script type="module" src="/assets/1.123456abcd.js"></script><script type="module" src="/assets/2.123456abcd.js"></script></body></html>"#;
    let id = "00112233-4455-6677-8899-aabbccddeeff";
    for chat in [None, Some(id)] {
        let page = bootstrap::application_html(html, chat);
        assert_eq!(
            page.contains(&format!("content=\"/local/{id}\"")),
            chat.is_some()
        );
        assert!(!page.contains("/oc/history"));
        assert!(!page.contains("data-oc-boot"));
        assert!(!page.contains("<template"));
        assert_eq!(page.matches("type=\"module\"").count(), 2);
        let order = [
            "<script src=\"/oc/start.",
            "<script src=\"/oc/bootstrap.js",
            "<script src=\"/oc/browser.",
            "<div id=\"root\"><div class=\"startup-loader\"",
            "/1.123456",
            "/2.123456",
        ];
        assert!(order
            .windows(2)
            .all(|pair| page.find(pair[0]).unwrap() < page.find(pair[1]).unwrap()));
    }
}

#[test]
fn primary_runtime_preload_uses_the_same_url_as_imports() {
    // 同时覆盖属性顺序和引号差异，不改图标、其他元数据或用户内容。
    let html = r#"<script type="module" src="/assets/main.js"></script><meta content='/assets/async/42.123456abcd.js' name='codex-primary-runtime-preload'><link rel="modulepreload" href="/assets/async/42.123456abcd.js"><meta name="icon" content="/assets/site.png">"#;
    let output = bootstrap::version_modules(html);
    let prefix = output
        .split("src=\"")
        .nth(1)
        .unwrap()
        .split("/assets/")
        .next()
        .unwrap();
    assert!(prefix.starts_with("/oc/modules/"));
    assert_eq!(
        output
            .matches(&format!("{prefix}/assets/async/42.123456abcd.js"))
            .count(),
        2
    );
    assert!(output.contains("content=\"/assets/site.png\""));
    assert_eq!(bootstrap::version_modules(&output), output);
}
