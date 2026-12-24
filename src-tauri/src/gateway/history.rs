//! 登录后的轻量阅读页与固定的历史查询接口。原始记录不落盘。
use super::{
    http::{error_response, gateway_page, json_response, response},
    Gateway,
};
use crate::locale::Locale;
use axum::{
    body::{to_bytes, Body},
    http::Request,
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    thread_id: Option<uuid::Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_ids: Option<Vec<uuid::Uuid>>,
    cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<uuid::Uuid>,
    search: Option<String>,
    #[serde(default)]
    quick: bool,
}

fn query(bytes: &[u8]) -> Option<Query> {
    let value: Query = serde_json::from_slice(bytes).ok()?;
    if value.thread_ids.as_ref().is_some_and(|ids| {
        ids.is_empty()
            || ids.len() > 100
            || value.thread_id.is_some()
            || value.cursor.is_some()
            || value.search.is_some()
            || value.quick
            || value.revision.is_some()
    }) || value.cursor.as_ref().is_some_and(|s| s.len() > 4096)
        || value
            .search
            .as_ref()
            .is_some_and(|s| s.chars().count() > 120)
        || (value.quick && (value.search.is_some() || value.cursor.is_some()))
        || (value.thread_id.is_some() && value.search.is_some())
        || (value.revision.is_some()
            && (value.thread_id.is_none() || value.cursor.is_some() || value.quick))
    {
        return None;
    }
    Some(value)
}

// 首屏与分页接口共用相同的宿主权限筛选。限制等待时间，不让桌面忙碌阻塞整个页面。
pub(super) async fn initial(g: &Gateway, conversation: Option<&str>) -> Option<(String, bool)> {
    let thread_id = match conversation {
        None => None,
        Some(value) => Some(uuid::Uuid::parse_str(value).ok()?),
    };
    // 实际持锁时先查索引，独立于正文预读的时间和大小。未持锁的会话不增加任何桌面请求。
    if let Some(id) = thread_id.filter(|id| writer_locked(&g.instance.codex_home(), *id)) {
        let indexed = tokio::time::timeout(
            std::time::Duration::from_millis(900),
            g.attachment.read_history(json!({"threadIds":[id]})),
        )
        .await;
        // 索引超时或宿主忙碌时，不把「未知」当作「可写」。阅读页仍要独立验证权限。
        let data = indexed.ok().and_then(Result::ok);
        if !loaded_here(data.as_ref(), id)
            && writer_locked(&g.instance.codex_home(), id)
            && g.settings.read().await["enhancements"]["historyReader"] == true
        {
            return Some((String::new(), true));
        }
    }
    // 仅内部文档请求可以携带 startup，公开接口的 Query 拒绝该字段。
    let q = json!({"threadId": thread_id, "quick": true, "startup": thread_id.is_some()});
    let mut data = tokio::time::timeout(
        std::time::Duration::from_millis(280),
        g.attachment.read_history(q),
    )
    .await
    .ok()?
    .ok()?;
    if g.settings.read().await["enhancements"]["historyReader"] != true {
        return None;
    }
    writer_state(g, &mut data);
    let occupied = data["thread"]["otherWriter"] == true;
    initial_data(&data, thread_id).map(|html| (html, occupied))
}

// 仅对确认已经由本宿主加载的会话直接启动完整界面。
fn loaded_here(data: Option<&serde_json::Value>, id: uuid::Uuid) -> bool {
    let Some(thread) = data.and_then(|d| d["threads"].get(0)) else {
        return false;
    };
    thread["id"] == id.to_string()
        && matches!(
            thread["state"].as_str(),
            Some("idle" | "active" | "systemError")
        )
}

// 仅能嵌入当前目标的只读结果。JSON 放在属性中，转义所有能改变 HTML 结构的字符。
fn initial_data(data: &serde_json::Value, thread_id: Option<uuid::Uuid>) -> Option<String> {
    let complete = thread_id.is_some() && data["completePage"] == true;
    let allowed = match thread_id {
        Some(id) => {
            data["thread"]["id"]
                .as_str()
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
                == Some(id)
                && data["messages"]
                    .as_array()
                    .is_some_and(|list| list.len() <= if complete { 80 } else { 3 })
        }
        None => data["threads"]
            .as_array()
            .is_some_and(|list| list.len() <= 5),
    };
    if !allowed {
        return None;
    }
    let value = data.to_string();
    let limit = if complete { 32768 } else { 16384 };
    (value.len() <= limit).then(|| {
        value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#39;")
    })
}

// 锁文件会在解锁后保留。仅读取当前账号可见会话的既有文件，使用非阻塞共享锁确认。
// 当前宿主已加载的会话不据此判定为其他进程持有。绝不删除锁文件。
fn other_writer(home: &std::path::Path, thread: &serde_json::Value) -> bool {
    if thread["state"] != "notLoaded" {
        return false;
    }
    let Some(id) = thread["id"]
        .as_str()
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
    else {
        return false;
    };
    writer_locked(home, id)
}

pub(super) fn writer_locked(home: &std::path::Path, id: uuid::Uuid) -> bool {
    let path = home.join("thread-writer-locks").join(format!("{id}.lock"));
    if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return false;
    }
    std::fs::File::open(path).is_ok_and(|file| {
        matches!(
            file.try_lock_shared(),
            Err(std::fs::TryLockError::WouldBlock)
        )
    })
}

fn writer_state(g: &Gateway, data: &mut serde_json::Value) {
    let home = g.instance.codex_home();
    if let Some(threads) = data
        .get_mut("threads")
        .and_then(serde_json::Value::as_array_mut)
    {
        for thread in threads {
            if other_writer(&home, thread) {
                thread["otherWriter"] = json!(true);
            }
        }
    } else if other_writer(&home, &data["thread"]) {
        data["thread"]["otherWriter"] = json!(true);
    } else if isolated(g)
        && data["thread"]["state"] == "idle"
        && data["thread"]["id"]
            .as_str()
            .and_then(|s| uuid::Uuid::parse_str(s).ok())
            .is_some_and(|id| writer_locked(&home, id))
    {
        data["thread"]["idleHere"] = json!(true);
    }
}

// 只有 Mac 独立窗口可提供本机空闲会话的主动退订。其他实例仍然只读。
pub(super) fn isolated(g: &Gateway) -> bool {
    cfg!(target_os = "macos")
        && !g.fixture
        && g.instance.kind == "daily"
        && g.instance.private_access.isolated_window
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Release {
    thread_id: uuid::Uuid,
}

// 只提交明确选取的单条会话。退订完成和实际文件锁释放分开检查。
async fn release_idle(g: &Gateway, request: Request<Body>) -> Response {
    if !isolated(g) {
        return json_response(403, json!({"disabled":true}));
    }
    let headers = request.headers().clone();
    let Some(q) = to_bytes(request.into_body(), 256)
        .await
        .ok()
        .and_then(|b| serde_json::from_slice::<Release>(&b).ok())
    else {
        return json_response(400, json!({"invalid":true}));
    };
    // 新的完整网页连接在本次检查结束后再注册。已断线、等待恢复的网页同样算占用。
    let Ok(_guard) = g.connections.admission.try_lock() else {
        return json_response(409, json!({"busy":true}));
    };
    if !g.connections.claims.lock().await.is_empty() || !g.connections.peers.lock().await.is_empty()
    {
        return json_response(409, json!({"busy":true}));
    }
    let home = g.instance.codex_home();
    if !writer_locked(&home, q.thread_id) {
        return json_response(409, json!({"unavailable":true}));
    }
    if g.session(&headers).await.is_none() {
        return json_response(401, json!({"expired":true}));
    }
    let outcome = g.attachment.release_idle_history(q.thread_id, None).await;
    match outcome.as_ref().ok().and_then(|data| data.as_str()) {
        Some("busy") => json_response(409, json!({"busy":true})),
        Some(reason @ ("queued" | "terminal" | "goal" | "retry")) => {
            json_response(409, json!({"reason":reason}))
        }
        Some("unsubscribed") => {
            g.connections.web_chats.lock().await.forget(q.thread_id);
            // 桌面延迟结束订阅。让阅读页查询后续状态，不长时间阻塞新连接。
            if writer_locked(&home, q.thread_id) {
                json_response(202, json!({"released":false}))
            } else {
                json_response(200, json!({"released":true}))
            }
        }
        _ => json_response(409, json!({"unavailable":true})),
    }
}

pub(super) async fn serve(
    g: &Gateway,
    request: Request<Body>,
    locale: Locale,
    session: &crate::auth::Session,
) -> Response {
    if g.settings.read().await["enhancements"]["historyReader"] != true {
        return json_response(403, json!({"disabled":true}));
    }
    match (request.uri().path(), request.method().as_str()) {
        ("/oc/history", "GET") => {
            // 只有当前实例具备预览入口时才显示链接。
            let previews = !g.instance.private_access.previews.is_empty()
                && g.settings.read().await["enhancements"]["privatePreview"] == true;
            let mut page = gateway_page(
                g,
                locale,
                include_str!("../../../gateway/pages/history.html"),
                &[(
                    "{{PREVIEW_VISIBILITY}}",
                    if previews { "" } else { "hidden" },
                )],
            );
            page.headers_mut().insert(
                "content-security-policy",
                concat!(
                    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; ",
                    "img-src 'self'; connect-src 'self'; frame-ancestors 'none'; ",
                    "base-uri 'none'; form-action 'none'"
                )
                .parse()
                .unwrap(),
            );
            page
        }
        ("/oc/history.js", "GET") => response(
            200,
            "text/javascript; charset=utf-8",
            include_str!("../../../dist/history.js"),
        ),
        ("/oc/history/release-idle", "POST") => release_idle(g, request).await,
        ("/oc/history/read", "POST") => {
            let headers = request.headers().clone();
            let Some(q) = to_bytes(request.into_body(), 16384)
                .await
                .ok()
                .and_then(|b| query(&b))
            else {
                return json_response(400, json!({"invalid":true}));
            };
            // 严格限定查询结构，宿主异常和会话信息都不写入错误响应。
            // 仅网关能指定登录作用域，传给宿主的随机分区标识不包含浏览器凭证。
            let mut payload = json!(q);
            if q.thread_id.is_some() && q.cursor.is_none() && !q.quick {
                payload["scope"] = json!(session.owner);
            }
            let result = g.attachment.read_history(payload).await;
            // 查询中途退出或关闭增强时不得把在途数据交给旧页面。
            if g.session(&headers).await.is_none() {
                g.attachment.forget_history(&session.owner).await;
                return json_response(401, json!({"expired":true}));
            }
            if g.settings.read().await["enhancements"]["historyReader"] != true {
                return json_response(403, json!({"disabled":true}));
            }
            match result {
                Ok(data) if data["missing"] == true => json_response(404, json!({"missing":true})),
                Ok(mut data) if data["threads"].is_array() || data["messages"].is_array() => {
                    writer_state(g, &mut data);
                    json_response(200, data)
                }
                _ => json_response(503, json!({"unavailable":true})),
            }
        }
        _ => error_response(405, locale.text("gateway.http.errors.unsupportedRequest")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_is_capped_escaped_and_scoped_to_the_requested_thread() {
        let id = uuid::Uuid::new_v4();
        let data =
            json!({"thread":{"id":id}, "messages":[{"text":"\"><img onerror='x'>&amp;{{READ}}"}]});
        let escaped = initial_data(&data, Some(id)).unwrap();
        assert!(!escaped.contains(['<', '>', '"', '\'']));
        assert!(escaped.contains("&amp;amp;"));
        assert!(initial_data(&data, Some(uuid::Uuid::new_v4())).is_none());
        assert!(initial_data(&data, None).is_none());
        assert!(initial_data(&json!({"threads":vec![1;6]}), None).is_none());
        assert!(initial_data(&json!({"threads":["a".repeat(17_000)]}), None).is_none());
    }

    #[test]
    fn complete_startup_pages_must_fit_both_limits() {
        let id = uuid::Uuid::new_v4();
        let mut data = json!({"thread":{"id":id},"messages":vec!["会话";25],"next":"older"});
        assert!(initial_data(&data, Some(id)).is_none());
        data["completePage"] = json!(true);
        assert!(initial_data(&data, Some(id)).is_some());
        data["messages"] = json!(vec!["a"; 81]);
        assert!(initial_data(&data, Some(id)).is_none());
        data["messages"] = json!(["字".repeat(11000)]);
        assert!(initial_data(&data, Some(id)).is_none());
    }

    #[test]
    fn busy_host_cannot_turn_a_held_writer_into_a_writable_link() {
        let id = uuid::Uuid::new_v4();
        assert!(!loaded_here(None, id));
        for state in ["notLoaded", "unknown", "idle", "active"] {
            let result = json!({"threads":[{"id":id,"state":state}]});
            assert_eq!(
                loaded_here(Some(&result), id),
                matches!(state, "idle" | "active")
            );
            assert!(!loaded_here(Some(&result), uuid::Uuid::new_v4()));
        }
        assert!(!loaded_here(Some(&json!({"threads":[]})), id));
    }

    #[test]
    fn only_other_live_writers_change_the_reading_mode() {
        // 空锁文件和本宿主已加载的会话均能正常打开，检查后原锁仍由原文件持有。
        let id = uuid::Uuid::new_v4();
        let home = std::env::temp_dir().join(format!("oc-writer-{id}"));
        let dir = home.join("thread-writer-locks");
        let path = dir.join(format!("{id}.lock"));
        std::fs::create_dir_all(&dir).unwrap();
        let thread = json!({"id":id,"state":"notLoaded"});
        assert!(!other_writer(&home, &thread));
        let file = std::fs::File::create(&path).unwrap();
        assert!(!other_writer(&home, &thread));
        file.try_lock().unwrap();
        assert!(other_writer(&home, &thread));
        assert!(!other_writer(&home, &json!({"id":id,"state":"idle"})));
        assert!(other_writer(&home, &thread));
        drop(file);
        assert!(!other_writer(&home, &thread));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn accepts_only_bounded_history_queries() {
        assert!(
            query(br#"{"threadId":"00112233-4455-6677-8899-aabbccddeeff","cursor":"next"}"#)
                .is_some()
        );
        assert!(query(br#"{"search":"game"}"#).is_some());
        for sample in [
            json!({"method":"other"}),
            json!({"scope":"invalid"}),
            json!({"threadIds":[]}),
            json!({"threadIds":vec![uuid::Uuid::new_v4();101]}),
            json!({"threadIds":[uuid::Uuid::new_v4()],"cursor":"old"}),
            json!({"threadIds":[uuid::Uuid::new_v4()],"threadId":uuid::Uuid::new_v4()}),
            json!({"revision":uuid::Uuid::new_v4()}),
            json!({"threadId":uuid::Uuid::new_v4(),"revision":"invalid"}),
            json!({"threadId":uuid::Uuid::new_v4(),"revision":uuid::Uuid::new_v4(),"cursor":"earlier"}),
            json!({"threadId":uuid::Uuid::new_v4(),"revision":uuid::Uuid::new_v4(),"quick":true}),
            json!({"quick":true,"startup":true}),
            json!({"quick":true, "cursor":"next"}),
            json!({"quick":true, "search":"filter"}),
            json!({"threadId":"invalid"}),
            json!({"cursor":"a".repeat(4097)}),
            json!({"search":"a".repeat(121)}),
            json!({"threadId":uuid::Uuid::new_v4(),"search":"filter"}),
        ] {
            assert!(query(sample.to_string().as_bytes()).is_none());
        }
    }
}
