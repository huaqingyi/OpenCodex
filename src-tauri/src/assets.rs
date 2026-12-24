//! 浏览器静态资源策略与 CDP 读取缓存。每次附着分配独立代次。
use crate::error::{Error, Result};
use axum::body::Bytes;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, LazyLock, Mutex},
};
use tokio::sync::watch;
use uuid::Uuid;

// 只对固定内容生成 URL，不在缓存键中包含任何登录或请求参数。
pub fn fingerprint(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

const MIB: usize = 1024 * 1024;
const MAX_ENTRY_BYTES: usize = 16 * MIB;
static POOL: LazyLock<Mutex<VecDeque<Entry>>> = LazyLock::new(Default::default);

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Policy {
    Fresh,
    Revalidate,
    Immutable,
}
pub fn policy(uri: &str) -> Policy {
    let path = uri.split('?').next().unwrap_or(uri);
    // 仅识别本地构建资源目录。带转义或路径跳转的请求不授予缓存策略。
    if !path.starts_with("/assets/")
        || path.split('/').skip(1).any(|p| {
            p.is_empty()
                || p == "."
                || p == ".."
                || !p
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return Policy::Fresh;
    }
    let file = path.rsplit('/').next().unwrap_or("");
    let Some((stem, ext)) = file.rsplit_once('.') else {
        return Policy::Fresh;
    };
    // 桌面端语言包带内容指纹，已经是压缩流。只缓存这一种固定格式，
    // 让手机刷新时复用语言包，避免扩大普通 JSON 和文件下载的缓存范围。
    if path.strip_prefix("/assets/locales/") == Some(file) && locale_bundle(file) {
        return Policy::Immutable;
    }
    if !matches!(
        ext,
        "js" | "mjs"
            | "css"
            | "woff"
            | "woff2"
            | "ttf"
            | "png"
            | "jpg"
            | "jpeg"
            | "svg"
            | "webp"
            | "gif"
            | "avif"
            | "ico"
    ) {
        return Policy::Fresh;
    }
    // 已用本机样式表核对：文件名为内容 XXH64 的前 12 位小写十六进制。
    if ext == "css"
        && path.strip_prefix("/assets/async/") == Some(file)
        && stem.len() == 12
        && stem
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Policy::Immutable;
    }
    // 入口和异步模块都采用「编号.内容指纹」；只认这两个目录，不扩大用户文件的缓存范围。
    if (path.strip_prefix("/assets/async/") == Some(file)
        || (ext == "js" && path.strip_prefix("/assets/") == Some(file)))
        && matches!(ext, "js" | "css")
        && stem.split_once('.').is_some_and(|(id, h)| {
            !id.is_empty()
                && id.bytes().all(|b| b.is_ascii_digit())
                && h.len() == 10
                && h.bytes().all(|b| b.is_ascii_hexdigit())
        })
    {
        Policy::Immutable
    } else {
        Policy::Revalidate
    }
}

fn locale_bundle(file: &str) -> bool {
    static BUNDLE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"^(?:keys\.[0-9a-f]{16}|[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}\.keys\.[0-9a-f]{16}\.[0-9a-f]{16})\.json\.codex-gzip$",
        ).unwrap()
    });
    BUNDLE.is_match(file)
}

#[derive(Clone)]
pub struct Asset {
    pub status: u16,
    pub kind: String,
    pub bytes: Bytes,
    pub tag: Option<String>,
}
impl Asset {
    pub fn new(status: u16, kind: String, bytes: Bytes, policy: Policy) -> Self {
        let mime = kind.split(';').next().unwrap_or("").trim();
        let eligible = status == 200
            && policy != Policy::Fresh
            && (mime.starts_with("image/")
                || mime.starts_with("font/")
                || matches!(
                    mime,
                    "text/javascript"
                        | "application/javascript"
                        | "text/css"
                        | "application/font-woff"
                        | "application/octet-stream"
                ));
        let tag = eligible.then(|| {
            format!(
                "\"{}\"",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes))
            )
        });
        Self {
            status,
            kind,
            bytes,
            tag,
        }
    }
}
struct Entry {
    generation: Uuid,
    path: String,
    asset: Asset,
    size: usize,
}
fn insert(pool: &mut VecDeque<Entry>, entry: Entry, local_limit: usize, total_limit: usize) {
    let mut local = entry.size;
    let mut total = entry.size;
    for e in pool.iter() {
        total += e.size;
        if e.generation == entry.generation {
            local += e.size;
        }
    }
    // 从最久未访问的一端淘汰；先满足单实例配额，再满足进程总配额。
    pool.retain(|e| {
        if local > local_limit && e.generation == entry.generation {
            local -= e.size;
            total -= e.size;
            false
        } else {
            true
        }
    });
    while total > total_limit {
        if let Some(e) = pool.pop_front() {
            total -= e.size
        } else {
            break;
        }
    }
    pool.push_back(entry);
}
type Flight = watch::Receiver<Option<Result<Asset>>>;
pub struct Generation {
    id: Uuid,
    flights: Mutex<HashMap<String, Flight>>,
}
impl Default for Generation {
    fn default() -> Self {
        Self {
            id: Uuid::new_v4(),
            flights: Mutex::default(),
        }
    }
}
impl Drop for Generation {
    fn drop(&mut self) {
        POOL.lock().unwrap().retain(|e| e.generation != self.id);
    }
}
impl Generation {
    pub async fn read<F>(self: &Arc<Self>, path: String, load: F) -> Result<Asset>
    where
        F: Future<Output = Result<Asset>> + Send + 'static,
    {
        let policy = policy(&path);
        if policy == Policy::Fresh {
            return load.await;
        }
        let mut rx = {
            let mut flights = self.flights.lock().unwrap();
            if policy == Policy::Immutable {
                let mut pool = POOL.lock().unwrap();
                if let Some(i) = pool
                    .iter()
                    .position(|e| e.generation == self.id && e.path == path)
                {
                    let entry = pool.remove(i).unwrap();
                    let result = entry.asset.clone();
                    pool.push_back(entry);
                    return Ok(result);
                }
            }
            if let Some(rx) = flights.get(&path) {
                rx.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                flights.insert(path.clone(), rx.clone());
                let generation = self.clone();
                // 读取任务独立于首个 HTTP 请求，标签页关闭不会中断其他等待者。
                tokio::spawn(async move {
                    let result = load.await;
                    let mut flights = generation.flights.lock().unwrap();
                    if let Ok(asset) = &result {
                        let size = asset.bytes.len() + path.len() + asset.kind.len() + 256;
                        if policy == Policy::Immutable
                            && asset.tag.is_some()
                            && size <= MAX_ENTRY_BYTES
                        {
                            insert(
                                &mut POOL.lock().unwrap(),
                                Entry {
                                    generation: generation.id,
                                    path: path.clone(),
                                    asset: asset.clone(),
                                    size,
                                },
                                64 * MIB,
                                256 * MIB,
                            );
                        }
                    }
                    flights.remove(&path);
                    tx.send_replace(Some(result));
                });
                rx
            }
        };
        rx.changed()
            .await
            .map_err(|_| Error::message("gateway.resources.errors.readInterrupted"))?;
        let result = rx.borrow().clone().unwrap();
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    const CHUNK: &str = "/assets/async/123.abcdefabcd.js";
    fn js(data: &'static str) -> Asset {
        Asset::new(
            200,
            "text/javascript".into(),
            Bytes::from_static(data.as_bytes()),
            Policy::Immutable,
        )
    }
    #[test]
    fn classify_only_public_build_assets() {
        assert_eq!(policy(CHUNK), Policy::Immutable);
        assert_eq!(policy("/assets/123.abcdefabcd.js"), Policy::Immutable);
        for name in [
            "/assets/123.abcdefabcd.css",
            "/assets/main.abcdefabcd.js",
            "/assets/async/dir/123.abcdefabcd.js",
            "/assets/123.abcdefabc.js",
        ] {
            assert_eq!(policy(name), Policy::Revalidate);
        }
        for path in [
            "/assets/locales/keys.0123456789abcdef.json.codex-gzip",
            "/assets/locales/zh-CN.keys.0123456789abcdef.abcd0123456789ab.json.codex-gzip",
        ] {
            assert_eq!(policy(path), Policy::Immutable);
        }
        for path in [
            "/assets/locales/keys.json.codex-gzip",
            "/assets/locales/zh-CN.keys.0123456789abcdef.json.codex-gzip",
            "/assets/other/keys.0123456789abcdef.json.codex-gzip",
            "/assets/locales/keys.0123456789abcdef.json",
        ] {
            assert_eq!(policy(path), Policy::Fresh);
        }
        assert_eq!(policy("/assets/async/1fb245946cf5.css"), Policy::Immutable);
        for path in [
            "/assets/1fb245946cf5.css",
            "/assets/async/nested/1fb245946cf5.css",
            "/assets/async/1fb245946cf5.js",
            "/assets/async/1fb245946cfz.css",
        ] {
            assert_eq!(policy(path), Policy::Revalidate);
        }
        assert_eq!(policy("/assets/main.js?v=2"), Policy::Revalidate);
        for path in [
            "/index.html",
            "/oc/bootstrap.js",
            "/oc/files/a.png",
            "/assets/../secret.js",
            "/assets/%2e%2e/x.js",
        ] {
            assert_eq!(policy(path), Policy::Fresh);
        }
        assert!(Asset::new(
            404,
            "text/javascript".into(),
            Bytes::new(),
            Policy::Immutable
        )
        .tag
        .is_none());
        assert!(
            Asset::new(200, "text/html".into(), Bytes::new(), Policy::Immutable)
                .tag
                .is_none()
        );
    }
    #[tokio::test]
    async fn concurrent_reads_updates_and_namespaces() {
        let g = Arc::new(Generation::default());
        let count = Arc::new(AtomicUsize::new(0));
        let read = |g: Arc<Generation>, path: &'static str, body: &'static str| {
            let count = count.clone();
            async move {
                g.read(path.into(), async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    tokio::task::yield_now().await;
                    Ok(js(body))
                })
                .await
                .unwrap()
            }
        };
        let (a, b) = tokio::join!(read(g.clone(), CHUNK, "v1"), read(g.clone(), CHUNK, "v1"));
        assert_eq!(a.bytes, b.bytes);
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(read(g.clone(), CHUNK, "unused").await.bytes, "v1");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(read(Arc::default(), CHUNK, "v2").await.bytes, "v2");
        assert_eq!(
            read(g.clone(), "/assets/async/123.abcdefabcd.js?a", "query")
                .await
                .bytes,
            "query"
        );
        let old = read(g.clone(), "/assets/main.js", "before").await;
        let new = read(g, "/assets/main.js", "after").await;
        assert_ne!(old.tag, new.tag);
    }
    // 旧请求必须在重新附着和首个标签页退出之后仍正确收尾。
    #[tokio::test]
    async fn cancelled_waiter_and_late_old_generation() {
        let old = Arc::new(Generation::default());
        let new = Arc::new(Generation::default());
        let (started, ready) = tokio::sync::oneshot::channel();
        let (finish, blocked) = tokio::sync::oneshot::channel();
        let owner = old.clone();
        let first = tokio::spawn(async move {
            owner
                .read(CHUNK.into(), async move {
                    started.send(()).unwrap();
                    blocked.await.unwrap();
                    Ok(js("old"))
                })
                .await
        });
        ready.await.unwrap();
        first.abort();
        assert_eq!(
            new.read(CHUNK.into(), async { Ok(js("new")) })
                .await
                .unwrap()
                .bytes,
            "new"
        );
        finish.send(()).unwrap();
        assert_eq!(
            old.read(CHUNK.into(), async { Err("重复读取".into()) })
                .await
                .unwrap()
                .bytes,
            "old"
        );
        assert_eq!(
            new.read(CHUNK.into(), async { Err("缓存遗漏".into()) })
                .await
                .unwrap()
                .bytes,
            "new"
        );
    }

    #[tokio::test]
    async fn failed_and_large_reads_do_not_fill_cache() {
        let g = Arc::new(Generation::default());
        assert!(g
            .read(CHUNK.into(), async { Err("读取失败".into()) })
            .await
            .is_err());
        let large = Asset::new(
            200,
            "application/javascript".into(),
            vec![0; MAX_ENTRY_BYTES + 1].into(),
            Policy::Immutable,
        );
        g.read(CHUNK.into(), async move { Ok(large) })
            .await
            .unwrap();
        assert_eq!(
            g.read(CHUNK.into(), async { Ok(js("retried")) })
                .await
                .unwrap()
                .bytes,
            "retried"
        );
    }

    #[test]
    fn eviction_respects_local_and_global_limits() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let mut pool = VecDeque::new();
        for (generation, path) in [(a, "a1"), (b, "b1"), (a, "a2"), (a, "a3"), (b, "b2")] {
            insert(
                &mut pool,
                Entry {
                    generation,
                    path: path.into(),
                    asset: js("data"),
                    size: 4,
                },
                8,
                12,
            );
        }
        assert_eq!(
            pool.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(),
            ["a2", "a3", "b2"]
        );
    }
}
