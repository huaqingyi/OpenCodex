//! 只连接本机已经注册的右侧网页。从不使用远端提交的地址、调试方法或脚本。
use super::Open;
use crate::{attachment::Live, cdp::Cdp, error::Result};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::timeout;

pub(super) struct Page(pub Cdp);

impl Drop for Page {
    fn drop(&mut self) {
        // 候选不匹配、超时和主动关闭都必须释放本地连接。
        self.0.close();
    }
}

pub(super) async fn resolve(
    live: &Live,
    client: &str,
    open: &Open,
    contents: Option<u64>,
) -> Option<Value> {
    let request = json!({
        "client":client,"conversationId":open.conversation_id,"browserTabId":open.browser_tab_id,
        "storage":open.storage,"width":open.width,"height":open.height,"contents":contents
    });
    let info = timeout(
        Duration::from_secs(2),
        live.cdp.eval(
            format!("globalThis.__ocEnhancements?.resolveBrowserPreview?.({request})"),
            live.main,
        ),
    )
    .await
    .ok()?
    .ok()?;
    info.is_object().then_some(info)
}

fn matches_target(target: &Value, url: &str) -> bool {
    let id = target["id"].as_str().unwrap_or_default();
    target["type"] == "page"
        && target["url"] == url
        && id.len() == 32
        && id.bytes().all(|ch| ch.is_ascii_hexdigit())
        && ["https://", "http://", "file://"]
            .iter()
            .any(|p| url.starts_with(p))
}

pub(super) async fn connect(live: &Live, info: &Value) -> Option<Page> {
    let url = info["url"].as_str()?;
    let identity = info["identity"].as_array()?;
    if identity.len() != 2 || !identity[1].is_number() {
        return None;
    }
    let list: Vec<Value> = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
        .ok()?
        .get(format!("http://127.0.0.1:{}/json/list", live.port))
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    // 同一网址可在多个会话打开。以原生 webview 的导航标识和页面时间原点共同核对。
    let mut found = None;
    for target in list.iter().filter(|t| matches_target(t, url)) {
        let id = target["id"].as_str()?;
        let endpoint = format!("ws://127.0.0.1:{}/devtools/page/{id}", live.port);
        let Ok(cdp) = Cdp::page(&endpoint).await else {
            continue;
        };
        let page = Page(cdp);
        let Ok(result) = page
            .0
            .call(
                "Runtime.evaluate",
                json!({
                    "expression":"[navigation.currentEntry?.key,performance.timeOrigin]",
                    "returnByValue":true,"throwOnSideEffect":true,"timeout":500
                }),
            )
            .await
        else {
            // 同网址的其他标签可能正在刷新，只能选取身份完全匹配的可用页面。
            continue;
        };
        if result["result"]["value"] == info["identity"] {
            if found.is_some() {
                return None;
            }
            found = Some(page);
        }
    }
    found
}

impl Page {
    pub(super) async fn resize(&self, width: u32, height: u32) -> Result<()> {
        self.0
            .call(
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width":width,"height":height,"deviceScaleFactor":1,"mobile":false
                }),
            )
            .await?;
        Ok(())
    }
    pub(super) async fn capture(&self) -> Option<String> {
        let mut value = self
            .0
            .call(
                "Page.captureScreenshot",
                json!({"format":"jpeg","quality":78,"fromSurface":true}),
            )
            .await
            .ok()?;
        match value["data"].take() {
            Value::String(data) if !data.is_empty() && data.len() <= 4 * 1024 * 1024 => Some(data),
            _ => None,
        }
    }
    pub(super) async fn reset(&self) {
        let _ = timeout(
            Duration::from_secs(1),
            self.0
                .call("Emulation.clearDeviceMetricsOverride", json!({})),
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_regular_matching_targets() {
        let mut target =
            json!({"type":"page","id":"0123456789abcdef0123456789abcdef","url":"https://a/"});
        assert!(matches_target(&target, "https://a/"));
        assert!(!matches_target(&target, "https://b/"));
        target["url"] = json!("app://-/index.html");
        assert!(!matches_target(&target, "app://-/index.html"));
        target["url"] = json!("https://a/");
        target["id"] = json!("../../browser");
        assert!(!matches_target(&target, "https://a/"));
    }
}
