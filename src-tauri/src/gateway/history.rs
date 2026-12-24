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
    cursor: Option<String>,
    search: Option<String>,
    #[serde(default)]
    quick: bool,
}

fn query(bytes: &[u8]) -> Option<Query> {
    let value: Query = serde_json::from_slice(bytes).ok()?;
    if value.cursor.as_ref().is_some_and(|s| s.len() > 4096)
        || value
            .search
            .as_ref()
            .is_some_and(|s| s.chars().count() > 120)
        || (value.quick && (value.search.is_some() || value.cursor.is_some()))
        || (value.thread_id.is_some() && value.search.is_some())
    {
        return None;
    }
    Some(value)
}

// 首屏与分页接口共用相同的宿主权限筛选。限制等待时间，不让桌面忙碌阻塞整个页面。
pub(super) async fn initial(g: &Gateway, conversation: Option<&str>) -> Option<String> {
    let thread_id = match conversation {
        None => None,
        Some(value) => Some(uuid::Uuid::parse_str(value).ok()?),
    };
    // 仅内部文档请求可以携带 startup，公开接口的 Query 拒绝该字段。
    let q = json!({"threadId": thread_id, "quick": true, "startup": thread_id.is_some()});
    let data = tokio::time::timeout(
        std::time::Duration::from_millis(280),
        g.attachment.read_history(q),
    )
    .await
    .ok()?
    .ok()?;
    if g.settings.read().await["enhancements"]["historyReader"] != true {
        return None;
    }
    initial_data(&data, thread_id)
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

pub(super) async fn serve(g: &Gateway, request: Request<Body>, locale: Locale) -> Response {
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
            include_str!("../../../gateway/pages/history.js"),
        ),
        ("/oc/history/read", "POST") => {
            let Some(q) = to_bytes(request.into_body(), 16384)
                .await
                .ok()
                .and_then(|b| query(&b))
            else {
                return json_response(400, json!({"invalid":true}));
            };
            // 严格限定查询结构，宿主异常和会话信息都不写入错误响应。
            match g.attachment.read_history(json!(q)).await {
                Ok(data) if data["missing"] == true => json_response(404, json!({"missing":true})),
                Ok(data) if data["threads"].is_array() || data["messages"].is_array() => {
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
    fn accepts_only_bounded_history_queries() {
        assert!(
            query(br#"{"threadId":"00112233-4455-6677-8899-aabbccddeeff","cursor":"next"}"#)
                .is_some()
        );
        assert!(query(br#"{"search":"game"}"#).is_some());
        for sample in [
            json!({"method":"other"}),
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
