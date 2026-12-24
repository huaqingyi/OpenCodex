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
use serde_json::json;
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::timeout;

#[derive(Default)]
pub(super) struct Leases(Mutex<HashSet<u64>>);
struct Lease<'a>(&'a Leases, u64);
impl Leases {
    // 两个浏览器不能同时改变同一个 webContents 的尺寸。
    fn acquire(&self, id: u64) -> Option<Lease<'_>> {
        let mut set = self.0.lock().ok()?;
        if set.len() >= 4 || !set.insert(id) {
            return None;
        }
        Some(Lease(self, id))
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
    let open: Open = serde_json::from_str(&data).ok()?;
    if !open.valid() || !viewer.active().await {
        return None;
    }
    let live = viewer.gateway.attachment.live.read().await.clone()?;
    let info = target::resolve(&live, &viewer.client, &open, None).await?;
    let lease = info["contents"]
        .as_u64()
        .and_then(|id| viewer.gateway.browser_views.acquire(id));
    let Some(lease) = lease else {
        let _ = send(
            socket,
            Message::Text(json!({"busy":true}).to_string().into()),
        )
        .await;
        return send(
            socket,
            Message::Close(Some(CloseFrame {
                code: 1000,
                reason: "busy".into(),
            })),
        )
        .await;
    };
    let page = timeout(Duration::from_secs(5), target::connect(&live, &info))
        .await
        .ok()??;
    if !viewer.active().await {
        return None;
    }
    // 任何路径退出都恢复网页的原始视口，再允许下一个客户端接管。
    let outcome = stream::run(viewer, socket, &live, &open, lease.1, &page).await;
    page.reset().await;
    // 仅发送固定的阶段描述，不记录访问地址、按键、页面内容或会话标识。
    if let Err(reason) = outcome {
        let _ = send(
            socket,
            Message::Close(Some(CloseFrame {
                code: 1011,
                reason: reason.into(),
            })),
        )
        .await;
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_a_single_controller_per_page() {
        let leases = Leases::default();
        let lease = leases.acquire(4).unwrap();
        assert!(leases.acquire(4).is_none());
        assert!(leases.acquire(5).is_some());
        drop(lease);
        assert!(leases.acquire(4).is_some());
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
