//! 只记住完整网页实际访问的本机会话，不扫描桌面历史或按锁文件批量退订。
use super::{connections::Connections, history, Gateway};
use serde_json::Value;
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
use uuid::Uuid;

const LIMIT: usize = 64;
const GRACE: Duration = Duration::from_secs(20);

struct Visit {
    id: Uuid,
    runtime: String,
    due: Instant,
    retry: u8,
}

#[derive(Default)]
pub(super) struct WebChats {
    visits: VecDeque<Visit>,
    idle_since: Option<Instant>,
}

impl WebChats {
    // 只采纳已接入宿主回报的完整路由，排除草稿、预览页和其他主机路径。
    pub(super) fn visit(&mut self, runtime: &str, path: &str) {
        let Some((kind, raw)) = path.strip_prefix('/').and_then(|s| s.split_once('/')) else {
            return;
        };
        if !matches!(kind, "local" | "conversation" | "thread")
            || raw.len() != 36
            || runtime.is_empty()
        {
            return;
        }
        let Ok(id) = Uuid::parse_str(raw) else { return };
        self.forget(id);
        if self.visits.len() == LIMIT {
            self.visits.pop_front();
        }
        self.visits.push_back(Visit {
            id,
            runtime: runtime.into(),
            due: Instant::now(),
            retry: 0,
        });
    }

    pub(super) fn forget(&mut self, id: Uuid) {
        self.visits.retain(|item| item.id != id);
    }

    pub(super) fn joined(&mut self) {
        self.idle_since = None;
    }

    pub(super) fn disconnected(&mut self, now: Instant) {
        self.idle_since = Some(now);
    }

    fn next(&mut self, now: Instant) -> Option<Visit> {
        if now.saturating_duration_since(self.idle_since?) < GRACE {
            return None;
        }
        let index = self.visits.iter().position(|visit| visit.due <= now)?;
        self.visits.remove(index)
    }

    // 活跃任务退避到最多五分钟再查。已退订、账号不可见、宿主切换均直接移除。
    fn retry(&mut self, mut visit: Visit, now: Instant) {
        visit.retry = (visit.retry + 1).min(5);
        visit.due = now + Duration::from_secs((15u64 << visit.retry).min(300));
        self.visits.push_back(visit);
    }
}

impl Gateway {
    // 复用网关已有的清理节拍。每次至多处理一个会话，新连接和可恢复的旧连接优先。
    pub(super) async fn sweep_web_chats(&self) {
        if !history::isolated(self) {
            return;
        }
        if self.settings.read().await["enhancements"]["historyReader"] != true {
            *self.connections.web_chats.lock().await = WebChats::default();
            return;
        }
        let home = self.instance.codex_home();
        self.connections
            .release_web_chat(&home, Instant::now(), |id, runtime| async move {
                // 只在原附着实例上执行，重连后的另一宿主不能被旧连接退订。
                self.attachment
                    .release_idle_history(id, Some(&runtime))
                    .await
                    .ok()
            })
            .await;
    }
}

impl Connections {
    pub(super) async fn release_web_chat<F>(
        &self,
        home: &std::path::Path,
        now: Instant,
        release: impl FnOnce(Uuid, String) -> F,
    ) where
        F: std::future::Future<Output = Option<Value>>,
    {
        let Ok(_guard) = self.admission.try_lock() else {
            return;
        };
        if !self.claims.lock().await.is_empty() || !self.peers.lock().await.is_empty() {
            return;
        }
        let mut chats = self.web_chats.lock().await;
        let Some(visit) = chats.next(now) else { return };
        if !history::writer_locked(home, visit.id) {
            return;
        }
        let outcome = release(visit.id, visit.runtime.clone()).await;
        if matches!(
            outcome.as_ref().and_then(Value::as_str),
            Some("busy" | "retry" | "queued" | "terminal" | "goal")
        ) {
            chats.retry(visit, now);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_real_web_routes_survive_and_reopen_resets_grace() {
        let mut chats = WebChats::default();
        let id = Uuid::new_v4();
        for path in [
            format!("/remote/{id}"),
            format!("/local/{id}/file"),
            "/local/client-new-thread:123".into(),
            format!("/oc/history#thread={id}"),
        ] {
            chats.visit("old", &path);
        }
        assert!(chats.visits.is_empty());
        chats.visit("old", &format!("/local/{id}"));
        chats.visit("current", &format!("/thread/{id}"));
        let now = Instant::now();
        chats.disconnected(now);
        assert!(chats.next(now + GRACE - Duration::from_secs(1)).is_none());
        chats.joined();
        assert!(chats.next(now + GRACE).is_none());
        chats.disconnected(now + GRACE);
        let visit = chats.next(now + GRACE * 2).unwrap();
        assert_eq!(visit.runtime, "current");
        assert!(chats.visits.is_empty());
    }

    #[test]
    fn active_work_backs_off_without_starving_other_chats() {
        let mut chats = WebChats::default();
        for _ in 0..LIMIT + 7 {
            chats.visit("host", &format!("/local/{}", Uuid::new_v4()));
        }
        assert_eq!(chats.visits.len(), LIMIT);
        let now = Instant::now();
        chats.disconnected(now);
        let at = now + GRACE;
        let first = chats.next(at).unwrap();
        let id = first.id;
        chats.retry(first, at);
        for _ in 1..LIMIT {
            assert_ne!(chats.next(at).unwrap().id, id);
        }
        assert!(chats.next(at).is_none());
        assert_eq!(chats.next(at + Duration::from_secs(30)).unwrap().id, id);
    }
}
