//! 帧确认与降频。每个连接只有一个在途 JPEG，输入和心跳不排入聊天消息。
use super::{
    input::{self, Event},
    send,
    target::{self, Page},
    Open, Viewer,
};
use crate::attachment::Live;
use axum::extract::ws::{Message, WebSocket};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::SinkExt;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::{sleep_until, timeout, timeout_at, Instant};

const LIMIT: Duration = Duration::from_secs(3);
const CAPTURE_LIMIT: Duration = Duration::from_secs(8);

// 一次导航可能跨越多次失败。用同一个截止时间，避免快速失败时重连风暴、慢失败时无限等待。
#[derive(Default)]
struct CaptureWindow {
    until: Option<Instant>,
}
impl CaptureWindow {
    fn deadline(&mut self, now: Instant) -> Instant {
        *self.until.get_or_insert(now + CAPTURE_LIMIT)
    }
    fn retry(&self, now: Instant) -> Result<Instant, &'static str> {
        let end = self.until.ok_or("capture unavailable")?;
        let elapsed = CAPTURE_LIMIT.saturating_sub(end.saturating_duration_since(now));
        let delay = if elapsed < Duration::from_secs(2) {
            220
        } else {
            550
        };
        let next = now + Duration::from_millis(delay);
        (next < end).then_some(next).ok_or("capture unavailable")
    }
}

fn cadence(idle: Duration) -> Duration {
    Duration::from_millis(if idle < Duration::from_secs(1) {
        80
    } else if idle < Duration::from_secs(4) {
        250
    } else {
        1000
    })
}

pub(super) async fn run(
    viewer: &Viewer,
    socket: &mut WebSocket,
    live: &Live,
    open: &Open,
    contents: u64,
    page: &Page,
) -> Result<(), &'static str> {
    let (mut w, mut h) = (open.width, open.height);
    timeout(LIMIT, page.resize(w, h))
        .await
        .map_err(|_| "resize timeout")?
        .map_err(|_| "cannot resize")?;
    let mut snapshot = Value::Null;
    let mut last_jpeg = String::new();
    let mut interaction = Instant::now();
    let mut capture = interaction;
    let mut verify = interaction;
    let mut seen = interaction;
    let mut rate_start = interaction;
    let mut events = 0;
    let mut window = CaptureWindow::default();
    let mut pending = None;
    let mut stale = false;
    let mut presented = false;
    let mut capturing = false;
    let mut waiting: Option<Instant> = None;
    loop {
        // 在每轮验证中检查主连接、设置、实例及内容编号。原生页面被替换后禁止沿用旧通道。
        if Instant::now() >= verify {
            if seen.elapsed() > Duration::from_secs(24)
                || waiting.is_some_and(|start| start.elapsed() > Duration::from_secs(10))
                || !viewer.active().await
                || !viewer
                    .gateway
                    .attachment
                    .live
                    .read()
                    .await
                    .as_ref()
                    .is_some_and(|v| v.marker == live.marker)
            {
                return Err("inactive");
            }
            let mut info = target::resolve(live, &viewer.client, open, Some(contents))
                .await
                .ok_or("page unavailable")?;
            if info["contents"] != contents {
                return Err("page changed");
            }
            capturing = info["capturing"] == true;
            if snapshot != info["snapshot"] {
                let next = info["snapshot"].take();
                if snapshot["url"] != next["url"] || snapshot["isLoading"] != next["isLoading"] {
                    // 跨页面或更换视口后，旧截图和迟到的确认不能重新启用旧画面的输入。
                    stale = pending.is_some();
                    last_jpeg.clear();
                    presented = false;
                }
                snapshot = next;
                let data = json!({"snapshot":snapshot}).to_string();
                if data.len() > 512 * 1024 {
                    return Err("snapshot limit");
                }
                send(socket, Message::Text(data.into()))
                    .await
                    .ok_or("socket")?;
                capture = Instant::now();
            }
            // 桌面短暂采集缩略图时只让出取帧机会，心跳和操作继续有序处理。
            verify = Instant::now()
                + Duration::from_millis(if capturing {
                    180
                } else if interaction.elapsed() < Duration::from_secs(2) {
                    350
                } else {
                    1000
                });
        }
        tokio::select! {
            _=sleep_until(verify)=>{},
            _=sleep_until(capture), if pending.is_none() && waiting.is_none() && !capturing=>{
                // 只有一个未完成的 CDP 请求，直接在当前任务轮询。等截图时仍可收心跳、关闭和输入。
                stale=false;
                pending=Some(Box::pin(timeout_at(window.deadline(Instant::now()),page.capture())));
            }
            result=async { pending.as_mut().unwrap().await }, if pending.is_some()=>{
                pending=None;
                let result=result.map_err(|_|"capture timeout")?;
                if stale || capturing {
                    window.until=None;
                    capture=Instant::now();
                    continue;
                }
                let Some(jpeg)=result else {
                    presented=false;
                    last_jpeg.clear();
                    capture=window.retry(Instant::now())?;
                    continue;
                };
                window.until=None;
                if jpeg!=last_jpeg {
                    if !viewer.active().await{return Err("inactive")}
                    let binary=STANDARD.decode(&jpeg).map_err(|_|"image data")?;
                    send(socket,Message::Binary(binary.into())).await.ok_or("socket")?;
                    last_jpeg=jpeg;
                    waiting=Some(Instant::now());
                }
                // 光标闪烁、广告动画等不会无限延长高频截图，只有用户操作才提频。
                capture=Instant::now()+cadence(interaction.elapsed());
            }
            message=socket.recv()=>{
                seen=Instant::now();
                if rate_start.elapsed()>=Duration::from_secs(1){events=0;rate_start=seen}
                events+=1;
                if events>150 || !viewer.active().await{return Err("input limit or inactive")}
                let data=match message.ok_or("socket")?.map_err(|_|"socket")?{
                    Message::Text(text)=>text,
                    Message::Ping(bytes)=>{send(socket,Message::Pong(bytes)).await.ok_or("socket")?;continue}
                    Message::Pong(_)=>continue,
                    Message::Close(_)=>{
                        // 收到 Close 时底层已经排好应答，必须在恢复视口之前发出。
                        let _=timeout(Duration::from_secs(1), socket.flush()).await;
                        return Ok(())
                    }
                    _=>return Err("bad input")
                };
                let event:Event=serde_json::from_str(&data).map_err(|_|"bad input")?;
                match event{
                    Event::Ack{}=>{
                        waiting.take().ok_or("unexpected ack")?;
                        presented=!last_jpeg.is_empty();
                        continue
                    }
                    Event::Ping{}=>{send(socket,Message::Text(r#"{"pong":true}"#.into())).await.ok_or("socket")?;continue}
                    Event::Resize{width,height}=>{
                        if !input::valid_size(width,height){return Err("size")}
                        if (w,h)==(width,height){continue}
                        (w,h)=(width,height);
                        timeout(LIMIT,page.resize(w,h)).await.map_err(|_|"resize timeout")?.map_err(|_|"cannot resize")?;
                        stale=pending.is_some();
                        last_jpeg.clear();
                        presented=false;
                    }
                    _ if !presented => continue,
                    event=>{
                        if let Some(editable)=timeout(LIMIT,input::dispatch(page,event,w,h)).await.map_err(|_|"input timeout")?.map_err(|_|"input unavailable")?{
                            send(socket,Message::Text(json!({"editable":editable}).to_string().into())).await.ok_or("socket")?;
                        }
                    }
                }
                interaction=Instant::now();
                // 输入可打断静止时的低频采集，但不让连续滚动无限推迟下一帧。
                capture=capture.min(interaction+Duration::from_millis(22));
                verify=verify.min(interaction+Duration::from_millis(250));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retries_survive_navigation_but_do_not_extend_the_deadline() {
        let start = Instant::now();
        let mut window = CaptureWindow::default();
        let end = window.deadline(start);
        let mut now = start;
        let mut attempts = 0;
        while let Ok(next) = window.retry(now) {
            assert_eq!(window.deadline(next), end);
            assert!(next > now && next < end);
            attempts += 1;
            now = next;
        }
        assert!(attempts > 3 && attempts < 32);
        assert!(now > start + Duration::from_secs(7));
        assert!(window.retry(end).is_err());
    }

    #[test]
    fn inactive_pages_slow_down() {
        assert!(cadence(Duration::ZERO) < cadence(Duration::from_secs(2)));
        assert!(cadence(Duration::from_secs(5)) >= Duration::from_secs(1));
    }
}
