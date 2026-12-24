//! 只连接本机已经注册的右侧网页。从不使用远端提交的地址、调试方法或脚本。
use super::Open;
use crate::{attachment::Live, cdp::Cdp, error::Result};
use futures_util::{stream, StreamExt};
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
    identify: bool,
) -> Option<Value> {
    let request = json!({
        "client":client,"conversationId":open.conversation_id,"browserTabId":open.browser_tab_id,
        "storage":open.storage,"lease":open.lease,"width":open.width,"height":open.height,"contents":contents,"identify":identify
    });
    let info = timeout(
        Duration::from_secs(if identify { 5 } else { 3 }),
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

pub(super) async fn release(live: &Live, open: &Open) {
    // 页面刷新或渲染器异常时由桌面端超时回收，这里只短暂等候正常交还。
    let key = json!(open.lease);
    let _ = timeout(
        Duration::from_secs(1),
        live.cdp.eval(
            format!("globalThis.__ocEnhancements?.endBrowserPreview?.({key})"),
            live.main,
        ),
    )
    .await;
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
    let candidates: Vec<_> = list
        .iter()
        .filter(|t| matches_target(t, url))
        .filter_map(|t| t["id"].as_str().map(str::to_owned))
        .collect();
    // 同网址的另一个窗口可能处于冻结状态。有限并发核验，失败的候选立即回收。
    let mut checks = stream::iter(candidates)
        .map(|id| async move {
            let endpoint = format!("ws://127.0.0.1:{}/devtools/page/{id}", live.port);
            timeout(Duration::from_millis(950), async {
                let page = Page(Cdp::page(&endpoint).await.ok()?);
                let result = page
                    .0
                    .call(
                        "Runtime.evaluate",
                        json!({
                            "expression":"[navigation.currentEntry?.key,performance.timeOrigin]",
                            "returnByValue":true,"throwOnSideEffect":true,"timeout":500
                        }),
                    )
                    .await
                    .ok()?;
                (result["result"]["value"] == info["identity"]).then_some(page)
            })
            .await
            .ok()
            .flatten()
        })
        .buffer_unordered(3);
    let mut found = None;
    while let Some(candidate) = checks.next().await {
        if let Some(page) = candidate {
            if found.is_some() {
                return None;
            }
            found = Some(page);
        }
    }
    found
}

// 布局使用逻辑像素，限制的是实际 JPEG 像素数。竖屏中保持原始长宽比，防止点击漂移。
pub(super) fn layout(width: u32, height: u32, content: f64) -> (u32, u32, f64) {
    if width >= 1024 || !content.is_finite() || content <= width as f64 * 1.08 {
        return (width, height, 1.0);
    }
    let w = (content.ceil() as u32).min(1920).min(width * 5);
    let h = (height as f64 * w as f64 / width as f64).round() as u32;
    let scale = 1.0_f64
        .min(1920.0 / w.max(h) as f64)
        .min((2073600.0 / (w as f64 * h as f64)).sqrt());
    (w, h, scale)
}

impl Page {
    pub(super) async fn content_width(&self) -> Option<f64> {
        let metrics = self.0.call("Page.getLayoutMetrics", json!({})).await.ok()?;
        metrics["cssContentSize"]["width"].as_f64()
    }
    pub(super) async fn resize(&self, width: u32, height: u32, scale: f64) -> Result<()> {
        self.0
            .call(
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width":width,"height":height,"deviceScaleFactor":scale,"mobile":false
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
    fn wide_layout_preserves_normalized_hit_testing_and_pixel_budget() {
        for (w, h, content) in [
            (393, 757, 1280.),
            (320, 640, 1600.),
            (700, 380, 1450.),
            (393, 757, 99999.),
        ] {
            let (x, y, scale) = layout(w, h, content);
            assert!(x >= w && x <= 1920);
            assert!((y as f64 * w as f64 / x as f64 - h as f64).abs() < 1.);
            assert!((x as f64 * scale).round() * (y as f64 * scale).round() <= 2100000.);
        }
        assert_eq!(layout(393, 757, 399.), (393, 757, 1.));
        assert_eq!(layout(393, 757, f64::NAN), (393, 757, 1.));
    }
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
