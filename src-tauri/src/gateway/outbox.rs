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

#[cfg(test)]
mod tests {
    use super::*;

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
