//! 单个右侧标签单独传输，画面不进入聊天队列、恢复历史或磁盘缓存。
mod input;
mod stream;
mod target;

use super::{
    http::{client, error_response, origin, query},
    Gateway,
};
use crate::auth::{now, Session};
use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket},
        State, WebSocketUpgrade,
    },
    http::{HeaderMap, Uri},
    response::Response,
};
use serde::Deserialize;
#[cfg(test)]
use serde_json::json;
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::{timeout, Instant};

#[derive(Default)]
pub(super) struct Leases(Mutex<HashSet<u64>>);
struct Lease<'a>(&'a Leases, u64);
impl Leases {
    // 两个浏览器不能同时改变同一个 webContents 的尺寸。
    fn acquire(&self, id: u64) -> Result<Lease<'_>, &'static str> {
        let mut set = self.0.lock().map_err(|_| "capacity")?;
        if set.contains(&id) {
            return Err("occupied");
        }
        if set.len() >= 4 {
            return Err("capacity");
        }
        set.insert(id);
        Ok(Lease(self, id))
    }
}
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if let Ok(mut set) = self.0 .0.lock() {
            set.remove(&self.1);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Open {
    conversation_id: String,
    browser_tab_id: String,
    storage: Option<String>,
    // 身份由网关生成，移动端不能指定或覆盖其他连接的取景租约。
    #[serde(skip, default = "uuid::Uuid::new_v4")]
    lease: uuid::Uuid,
    width: u32,
    height: u32,
}

impl Open {
    fn valid(&self) -> bool {
        input::valid_size(self.width, self.height)
            && [&self.conversation_id, &self.browser_tab_id]
                .iter()
                .all(|v| (1..=256).contains(&v.len()) && !v.chars().any(char::is_control))
            && self.storage.as_ref().is_none_or(|id| id.len() <= 80)
    }
}

struct Viewer {
    gateway: Arc<Gateway>,
    client: String,
    session: Session,
}

impl Viewer {
    async fn active(&self) -> bool {
        self.session.expires > now()
            && self
                .gateway
                .active(&self.client, &self.session)
                .await
                .is_ok()
            && self.gateway.settings.read().await["enhancements"]["browserPreview"] == true
    }
}

pub(super) async fn upgrade(
    State(g): State<Arc<Gateway>>,
    headers: HeaderMap,
    uri: Uri,
    upgrade: WebSocketUpgrade,
) -> Response {
    let locale = g.locale().await;
    if !origin(&headers) || !g.valid_scheme(&headers) {
        return error_response(403, locale.text("gateway.http.errors.originMismatch"));
    }
    let Some(session) = g.session(&headers).await else {
        return error_response(401, locale.text("gateway.auth.errors.signInRequired"));
    };
    let Ok(client) = client(&query(&uri)) else {
        return error_response(400, locale.text("gateway.sessions.errors.invalidClientId"));
    };
    let viewer = Viewer {
        gateway: g,
        client,
        session,
    };
    if !viewer.active().await {
        return error_response(
            403,
            locale.text("gateway.sessions.errors.activeConnectionRequired"),
        );
    }
    upgrade
        .max_frame_size(16384)
        .max_message_size(16384)
        .on_upgrade(move |mut socket| async move {
            // 对端已关闭时由读取处立即完成握手。只有服务端主动退出才发送新的关闭帧。
            if serve(&viewer, &mut socket).await.is_none() {
                let _ = send(&mut socket, Message::Close(None)).await;
            }
        })
}

async fn send(socket: &mut WebSocket, message: Message) -> Option<()> {
    timeout(Duration::from_secs(3), socket.send(message))
        .await
        .ok()?
        .ok()
}

async fn serve(viewer: &Viewer, socket: &mut WebSocket) -> Option<()> {
    let Message::Text(data) = timeout(Duration::from_secs(5), socket.recv())
        .await
        .ok()??
        .ok()?
    else {
        return None;
    };
    let mut open: Open = serde_json::from_str(&data).ok()?;
    if !open.valid() || !viewer.active().await {
        return None;
    }
    let live = viewer.gateway.attachment.live.read().await.clone()?;
    // 刚创建的 webview 还在注册时，在同一条连接里短等，避免每次重试又开一个窗口。
    let mut phase = "loading";
    let mut id = None;
    for delay in [0, 140, 260, 500, 850] {
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        if !viewer.active().await {
            return None;
        }
        let Some(info) = target::resolve(&live, &viewer.client, &open, None, false).await else {
            continue;
        };
        id = info["contents"].as_u64();
        if id.is_some() {
            break;
        }
        phase = match info["reason"].as_str() {
            Some("transfer") => "transfer",
            Some("missing") => "missing",
            _ => "loading",
        };
    }
    let Some(id) = id else {
        return finish(socket, phase).await;
    };
    let lease = match viewer.gateway.browser_views.acquire(id) {
        Ok(lease) => lease,
        Err(reason) => return finish(socket, reason).await,
    };
    // 所有提前返回、超时、断线都走同一个结束路径。租约归还前先撤销本次取景。
    let result = run_lease(viewer, socket, &live, &mut open, lease.1).await;
    target::release(&live, &open).await;
    drop(lease);
    match result {
        Ok(()) => Some(()),
        Err(reason) => finish(socket, reason).await,
    }
}

async fn finish(socket: &mut WebSocket, reason: &'static str) -> Option<()> {
    // 不向浏览器传回地址、页面内容或本机错误堆栈。
    send(
        socket,
        Message::Close(Some(CloseFrame {
            code: if matches!(
                reason,
                "occupied" | "capacity" | "missing" | "transfer" | "loading" | "mode"
            ) {
                1000
            } else {
                1011
            },
            reason: reason.into(),
        })),
    )
    .await
}

async fn run_lease(
    viewer: &Viewer,
    socket: &mut WebSocket,
    live: &crate::attachment::Live,
    open: &mut Open,
    id: u64,
) -> Result<(), &'static str> {
    let mut retries = Rebind::default();
    loop {
        // 每次重建都必须验证原内容编号以及最新导航身份，不允许隐式创建页面。
        let info = target::resolve(live, &viewer.client, open, Some(id), true)
            .await
            .filter(|value| value["contents"] == id)
            .ok_or("identity")?;
        let watching = info["busy"] == true;
        let page = timeout(Duration::from_secs(4), target::connect(live, &info))
            .await
            .map_err(|_| "target timeout")?
            .ok_or("target")?;
        if !viewer.active().await {
            return Err("inactive");
        }
        // 后台任务独占输入和尺寸时，当前连接只传送其原始画面。
        let result = stream::run(viewer, socket, live, open, id, &page, watching).await;
        if !watching {
            page.reset().await
        }
        drop(page);
        if !matches!(result, Err("capture timeout" | "capture unavailable"))
            || !retries.allow(Instant::now())
            || !viewer.active().await
        {
            return result;
        }
    }
}

// 反复超时的页面必须退出，不能长期持有通道并循环创建本地连接。
#[derive(Default)]
struct Rebind {
    first: Option<Instant>,
    count: u8,
}
impl Rebind {
    fn allow(&mut self, now: Instant) -> bool {
        if self
            .first
            .is_none_or(|start| now.duration_since(start) >= Duration::from_secs(12))
        {
            self.first = Some(now);
            self.count = 0;
        }
        if self.count >= 2 {
            return false;
        }
        self.count += 1;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stalled_capture_has_a_bounded_rebind_window() {
        let mut retries = Rebind::default();
        let start = Instant::now();
        assert!(retries.allow(start));
        assert!(retries.allow(start + Duration::from_secs(3)));
        assert!(!retries.allow(start + Duration::from_secs(6)));
        assert!(retries.allow(start + Duration::from_secs(13)));
    }
    #[test]
    fn keeps_a_single_controller_per_page() {
        let leases = Leases::default();
        let lease = leases.acquire(4).unwrap();
        assert!(matches!(leases.acquire(4), Err("occupied")));
        assert!(leases.acquire(5).is_ok());
        drop(lease);
        assert!(leases.acquire(4).is_ok());
    }
    #[test]
    fn opening_cannot_supply_a_debug_target_or_ambiguous_route() {
        let v = json!({"conversationId":"a","browserTabId":"t","width":430,"height":730});
        assert!(serde_json::from_value::<Open>(v.clone()).unwrap().valid());
        let mut invalid = v.clone();
        invalid["browserTabId"] = json!("tab\0x");
        assert!(!serde_json::from_value::<Open>(invalid).unwrap().valid());
        let mut extra = v;
        extra["url"] = json!("https://example.org/");
        assert!(serde_json::from_value::<Open>(extra).is_err());
    }
}
