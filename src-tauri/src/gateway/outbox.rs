//! 每条连接只允许有限数量和字节的待发送数据，慢端不能阻塞其他网页。
use axum::extract::ws::Message;
use std::sync::Arc;
use tokio::sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore};

// 覆盖完整的 4096 帧、64 MiB 重放窗口，并为握手、路由和确认留余量。
const FRAMES: usize = 4352;
const BYTES: usize = 72 * 1024 * 1024;
pub(super) struct Packet(pub Message, pub OwnedSemaphorePermit);
#[derive(Clone)]
pub(super) struct Socket {
    tx: mpsc::Sender<Packet>,
    budget: Arc<Semaphore>,
    overflow: watch::Sender<bool>,
}

impl Socket {
    pub(super) fn channel() -> (Self, mpsc::Receiver<Packet>, watch::Receiver<bool>) {
        Self::with_limits(FRAMES, BYTES)
    }
    fn with_limits(
        count: usize,
        bytes: usize,
    ) -> (Self, mpsc::Receiver<Packet>, watch::Receiver<bool>) {
        let (tx, rx) = mpsc::channel(count);
        let (overflow, stop) = watch::channel(false);
        (
            Self {
                tx,
                budget: Arc::new(Semaphore::new(bytes)),
                overflow,
            },
            rx,
            stop,
        )
    }
    pub(super) fn same_channel(&self, other: &Self) -> bool {
        self.tx.same_channel(&other.tx)
    }
    pub(super) fn send(&self, message: Message) -> Result<(), ()> {
        if *self.overflow.borrow() {
            return Err(());
        }
        let len = match &message {
            Message::Text(text) => text.len(),
            Message::Binary(bytes) | Message::Ping(bytes) | Message::Pong(bytes) => bytes.len(),
            Message::Close(_) => 0,
        };
        if let Some(permit) = u32::try_from(len)
            .ok()
            .and_then(|n| self.budget.clone().try_acquire_many_owned(n).ok())
        {
            if self.tx.try_send(Packet(message, permit)).is_ok() {
                return Ok(());
            }
        }
        // 不允许缺帧后继续发送。让连接按最后确认的序号恢复或重新绑定。
        self.overflow.send_replace(true);
        Err(())
    }
}

// 只合并已经入队的小帧，不为了凑批增加计时器。保留原始确认序号和字节配额，
// 保证断线重放仍可从任意一帧开始。排在后面的大帧和控制帧留到下一次写入。
const GROUP_LIMIT: usize = 32;
const GROUP_BYTES: usize = 64 * 1024;

fn small_frame(message: &Message) -> Option<&str> {
    let Message::Text(body) = message else {
        return None;
    };
    (body.len() < 8192
        && (body.starts_with(r#"{"op":"frame","#)
            || body.starts_with(r#"{"op":"ack","#)
            || (body.starts_with(r#"{"ack":"#) && body.ends_with(r#","op":"ack"}"#))))
    .then_some(body.as_str())
}

pub(super) struct Writer {
    rx: mpsc::Receiver<Packet>,
    next: Option<Packet>,
    grouped: bool,
}

impl Writer {
    pub(super) fn new(rx: mpsc::Receiver<Packet>, grouped: bool) -> Self {
        Self {
            rx,
            next: None,
            grouped,
        }
    }
    pub(super) async fn recv(&mut self) -> Option<Packet> {
        let Packet(first, mut permits) = match self.next.take() {
            Some(packet) => packet,
            None => self.rx.recv().await?,
        };
        let mut count = 1;
        if !self.grouped || self.rx.is_empty() {
            return Some(Packet(first, permits));
        }
        let Some(start) = small_frame(&first) else {
            return Some(Packet(first, permits));
        };
        let mut buffer = String::new();
        while count < GROUP_LIMIT {
            let Ok(next) = self.rx.try_recv() else { break };
            let Some(text) =
                small_frame(&next.0).filter(|s| buffer.len() + s.len() + 3 <= GROUP_BYTES)
            else {
                self.next = Some(next);
                break;
            };
            if buffer.is_empty() {
                buffer.reserve(start.len() + text.len() + 32);
                buffer.push_str(r#"{"op":"frames","items":["#);
                buffer.push_str(start);
            }
            buffer.push(',');
            buffer.push_str(text);
            // 队列内的额度来自同一个信号量，单条消息无需分配额外容器。
            permits.merge(next.1);
            count += 1;
        }
        if buffer.is_empty() {
            return Some(Packet(first, permits));
        }
        buffer.push_str("]}");
        Some(Packet(Message::Text(buffer.into()), permits))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn groups_only_adjacent_frames_and_keeps_permits_until_written() {
        for grouped in [true, false] {
            let (tx, rx, _) = Socket::channel();
            let mut out = Writer::new(rx, grouped);
            let mut original = Vec::new();
            for seq in 0..100 {
                let line = match seq {
                    0 => r#"{"op":"session"}"#.to_string(),
                    20 => r#"{"op":"alive"}"#.to_string(),
                    40 => format!(
                        r#"{{"op":"frame","seq":40,"value":"{}"}}"#,
                        "a".repeat(8300)
                    ),
                    60 => r#"{"ack":5,"op":"ack"}"#.to_string(),
                    _ => format!(r#"{{"op":"frame","seq":{seq},"value":null}}"#),
                };
                original.push(serde_json::from_str::<serde_json::Value>(&line).unwrap());
                tx.send(Message::Text(line.into())).unwrap();
            }
            tx.send(Message::Close(None)).unwrap();
            let mut all = Vec::new();
            let mut writes = 0;
            while let Some(Packet(msg, permits)) = out.recv().await {
                let Message::Text(text) = msg else {
                    assert!(matches!(msg, Message::Close(_)));
                    break;
                };
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                assert!(tx.budget.available_permits() < BYTES);
                writes += 1;
                if value["op"] == "frames" {
                    assert!(grouped && text.len() <= GROUP_BYTES);
                    let items = value["items"].as_array().unwrap();
                    assert!((2..=GROUP_LIMIT).contains(&items.len()));
                    assert_eq!(
                        permits.num_permits(),
                        items.iter().map(|v| v.to_string().len()).sum::<usize>()
                    );
                    assert!(items.iter().all(|i| i["op"] == "frame" || i["op"] == "ack"));
                    all.extend_from_slice(items);
                } else {
                    all.push(value)
                }
            }
            assert_eq!(all, original);
            assert_eq!(tx.budget.available_permits(), BYTES);
            assert!(if grouped { writes < 12 } else { writes == 100 });
        }
    }

    #[test]
    fn exhaustion_stops_the_stream_instead_of_skipping_a_frame() {
        for (n, bytes) in [(1, 100), (5, 3)] {
            let (tx, mut rx, stop) = Socket::with_limits(n, bytes);
            tx.send(Message::Text("abc".into())).unwrap();
            assert!(tx.send(Message::Text("x".into())).is_err());
            assert!(*stop.borrow());
            drop(rx.try_recv().unwrap());
            assert!(tx.send(Message::Text("z".into())).is_err());
            assert_eq!(tx.budget.available_permits(), bytes);
        }
    }

    #[test]
    fn receipt_releases_bytes_only_when_the_writer_finishes() {
        let (tx, mut rx, stop) = Socket::with_limits(3, 6);
        for _ in 0..5000 {
            tx.send(Message::Text("测试".into())).unwrap();
            let packet = rx.try_recv().unwrap();
            assert_eq!(tx.budget.available_permits(), 0);
            drop(packet);
        }
        assert!(!*stop.borrow());
        assert_eq!(tx.budget.available_permits(), 6);
    }
}
