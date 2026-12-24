//! 接收有限的网页输入，坐标以当前画面为准，不接受自由格式的调试协议参数。
use super::target::Page;
use crate::error::Result;
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize, Debug)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Event {
    Ack {},
    Ping {},
    Resize {
        width: u32,
        height: u32,
    },
    Click {
        x: f64,
        y: f64,
        #[serde(default)]
        double: bool,
    },
    Move {
        x: f64,
        y: f64,
    },
    Wheel {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    Text {
        text: String,
    },
    Key {
        key: String,
        #[serde(default)]
        shift: bool,
    },
}

pub(super) fn valid_size(width: u32, height: u32) -> bool {
    (48..=1920).contains(&width) && (48..=1920).contains(&height) && width * height <= 2_100_000
}

fn key_code(key: &str) -> Option<i32> {
    Some(match key {
        "Backspace" => 8,
        "Tab" => 9,
        "Enter" => 13,
        "Escape" => 27,
        "PageUp" => 33,
        "PageDown" => 34,
        "End" => 35,
        "Home" => 36,
        "ArrowLeft" => 37,
        "ArrowUp" => 38,
        "ArrowRight" => 39,
        "ArrowDown" => 40,
        "Delete" => 46,
        _ => return None,
    })
}

pub(super) async fn dispatch(page: &Page, event: Event, w: u32, h: u32) -> Result<Option<bool>> {
    let position = |x: f64, y: f64| -> Result<(f64, f64)> {
        if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
            return Err("coordinate".into());
        }
        Ok((
            (x * w as f64).min((w - 1) as f64),
            (y * h as f64).min((h - 1) as f64),
        ))
    };
    let cdp = &page.0;
    match event {
        Event::Click { x, y, double } => {
            let (x, y) = position(x, y)?;
            for kind in ["mousePressed", "mouseReleased"] {
                cdp.call("Input.dispatchMouseEvent",json!({"type":kind,"x":x,"y":y,"button":"left","clickCount":if double{2}else{1}})).await?;
            }
        }
        Event::Move { x, y } => {
            let (x, y) = position(x, y)?;
            cdp.call(
                "Input.dispatchMouseEvent",
                json!({"type":"mouseMoved","x":x,"y":y}),
            )
            .await?;
            return Ok(None);
        }
        Event::Wheel { x, y, dx, dy } if dx.abs() <= 2000.0 && dy.abs() <= 2000.0 => {
            let (x, y) = position(x, y)?;
            cdp.call(
                "Input.dispatchMouseEvent",
                json!({"type":"mouseWheel","x":x,"y":y,"deltaX":dx,"deltaY":dy}),
            )
            .await?;
            return Ok(None);
        }
        Event::Text { text } if !text.is_empty() && text.len() <= 8192 => {
            cdp.call("Input.insertText", json!({"text":text})).await?;
            return Ok(None);
        }
        Event::Key { key, shift } => {
            let code = key_code(&key).ok_or("key")?;
            for kind in ["keyDown", "keyUp"] {
                let mut params = json!({"type":kind,"key":key,"code":key,"windowsVirtualKeyCode":code,"modifiers":if shift{8}else{0}});
                if key == "Enter" && kind == "keyDown" {
                    params["text"] = json!("\r")
                }
                cdp.call("Input.dispatchKeyEvent", params).await?;
            }
        }
        _ => return Err("event".into()),
    }
    // 只反馈是否需要软键盘，不读取页面输入内容。
    let active=cdp.call("Runtime.evaluate",json!({
        "expression":"(()=>{let e=document.activeElement;while(e?.shadowRoot?.activeElement)e=e.shadowRoot.activeElement;return !!e&&!e.disabled&&!e.readOnly&&(e.isContentEditable||e.matches('textarea,input:not([type]),input:is([type=text],[type=url],[type=search],[type=email],[type=password],[type=number],[type=tel])'))})()",
        "returnByValue":true,"timeout":400
    })).await.ok();
    Ok(active.and_then(|v| v["result"]["value"].as_bool()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_portrait_rejects_unbounded_controls() {
        assert!(valid_size(390, 730));
        assert!(!valid_size(0, 730));
        assert!(!valid_size(1920, 1920));
        assert!(!valid_size(u32::MAX, 500));
        assert!(key_code("Enter").is_some());
        assert!(key_code("Meta").is_none());
        for data in [
            r#"{"op":"click","x":0.5,"y":0.2,"method":"ignored"}"#,
            r#"{"op":"ack","target":"other"}"#,
            r#"{"op":"navigate","url":"https://test.invalid/"}"#,
        ] {
            assert!(serde_json::from_str::<Event>(data).is_err())
        }
    }
}
