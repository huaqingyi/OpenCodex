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

fn writer_locked(home: &std::path::Path, id: uuid::Uuid) -> bool {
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
    }
}

// 历史查询只读取记录，网页的打开、关闭和重连均不改变桌面的会话订阅。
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
