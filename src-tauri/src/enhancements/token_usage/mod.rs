//! Token 增强的宿主入口。只返回统计数字和用于计价的模型信息。
mod context;
pub(crate) mod i18n;
mod pricing;
mod rollout;

use crate::{
    config::Instance,
    error::{err, Result},
};
pub use pricing::{PriceSnapshot, Prices};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

#[derive(Clone, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct UsageQuery {
    thread_id: Option<Uuid>,
    #[serde(default)]
    turn_ids: Vec<Uuid>,
    #[serde(default)]
    context_details: bool,
    #[serde(default)]
    subagent: bool,
    #[serde(default)]
    include_subagents: bool,
}

impl UsageQuery {
    pub fn setting(&self) -> &'static str {
        if self.subagent {
            "subagent"
        } else if self.context_details {
            "contextDetails"
        } else {
            "tokenUsage"
        }
    }
}

#[derive(Clone)]
pub struct UsageSource {
    data: Arc<Mutex<rollout::Rollouts>>,
    flights: Arc<Mutex<HashMap<UsageQuery, Flight>>>,
}

type Flight = watch::Receiver<Option<Arc<Result<Value>>>>;

impl UsageSource {
    pub fn new(instance: &Instance) -> Self {
        let home = instance.codex_home();
        Self {
            data: Arc::new(Mutex::new(rollout::Rollouts::new(home))),
            flights: Default::default(),
        }
    }

    pub async fn read(&self, mut query: UsageQuery) -> Result<Value> {
        query.turn_ids.truncate(64);
        if !query.subagent && !query.context_details && query.turn_ids.is_empty() {
            return Ok(json!({}));
        }
        // 查询按轮次集合返回，先归一化请求。只共用正在执行的读取，完成后不复用旧状态。
        if query.context_details || query.subagent {
            query.turn_ids.clear();
        } else {
            query.turn_ids.sort_unstable();
            query.turn_ids.dedup();
        }
        let mut flights = self.flights.lock().await;
        let mut flight = if let Some(existing) = flights.get(&query) {
            existing.clone()
        } else {
            let (tx, rx) = watch::channel(None);
            flights.insert(query.clone(), rx.clone());
            let this = self.clone();
            tokio::spawn(async move {
                // 在异步侧等待实例锁，避免每个手机和网页各占一个阻塞线程等待文件读取。
                let data = this.data.clone().lock_owned().await;
                let mut flights = this.flights.lock().await;
                if tx.receiver_count() == 1 {
                    // 表中的保留项之外没有调用者，已取消的排队任务可直接丢弃。
                    flights.remove(&query);
                    return;
                }
                drop(flights);
                let job = query.clone();
                let result = tokio::task::spawn_blocking(move || Self::lookup(data, job))
                    .await
                    .map_err(err);
                this.flights.lock().await.remove(&query);
                let _ = tx.send(Some(Arc::new(result)));
            });
            rx
        };
        drop(flights);
        flight.changed().await.map_err(err)?;
        let result = flight.borrow_and_update().clone().unwrap();
        drop(flight);
        Arc::unwrap_or_clone(result)
    }

    fn lookup(
        mut source: tokio::sync::OwnedMutexGuard<rollout::Rollouts>,
        query: UsageQuery,
    ) -> Value {
        // 标题环只读取当前线程的窗口数字，不需要解析上下文分类。
        if query.subagent {
            return json!(query.thread_id.and_then(|id| source.window_usage(id)));
        }
        if query.context_details {
            return json!(query
                .thread_id
                .and_then(|id| source.context(id, query.include_subagents)));
        }
        json!(source.read(query.thread_id, &query.turn_ids, query.include_subagents))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shares_equivalent_reads_and_drops_abandoned_work() {
        let source = UsageSource {
            data: Arc::new(Mutex::new(rollout::Rollouts::new(
                std::env::temp_dir().join(Uuid::new_v4().to_string()),
            ))),
            flights: Default::default(),
        };
        // 人为占用解析器使并发顺序确定，不依赖机器速度。
        let hold = source.data.lock().await;
        let [a, b, c] = std::array::from_fn(|_| Uuid::new_v4());
        let read = |ids: Vec<Uuid>| {
            let source = source.clone();
            tokio::spawn(async move {
                let query = serde_json::from_value(json!({"turnIds":ids})).unwrap();
                source.read(query).await
            })
        };
        let first = read(vec![a, b, a]);
        let second = read(vec![b, a]);
        let cancelled = read(vec![c]);
        tokio::task::yield_now().await;
        assert_eq!(source.flights.lock().await.len(), 2);
        cancelled.abort();
        let _ = cancelled.await;
        drop(hold);
        assert_eq!(
            first.await.unwrap().unwrap(),
            second.await.unwrap().unwrap()
        );
        tokio::task::yield_now().await;
        assert!(source.flights.lock().await.is_empty());
    }
}
