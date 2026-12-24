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
}

fn query(bytes: &[u8]) -> Option<Query> {
    let value: Query = serde_json::from_slice(bytes).ok()?;
    if value.cursor.as_ref().is_some_and(|s| s.len() > 4096)
        || value
            .search
            .as_ref()
            .is_some_and(|s| s.chars().count() > 120)
        || (value.thread_id.is_some() && value.search.is_some())
    {
        return None;
    }
    Some(value)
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
    fn accepts_only_bounded_history_queries() {
        assert!(
            query(br#"{"threadId":"00112233-4455-6677-8899-aabbccddeeff","cursor":"next"}"#)
                .is_some()
        );
        assert!(query(br#"{"search":"game"}"#).is_some());
        for sample in [
            json!({"method":"other"}),
            json!({"threadId":"invalid"}),
            json!({"cursor":"a".repeat(4097)}),
            json!({"search":"a".repeat(121)}),
            json!({"threadId":uuid::Uuid::new_v4(),"search":"filter"}),
        ] {
            assert!(query(sample.to_string().as_bytes()).is_none());
        }
    }
}
