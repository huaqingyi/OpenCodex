//! 在资源鉴权和读取之后协商传输表示，再按选中的表示处理条件请求。
use axum::{
    body::{to_bytes, Body, Bytes, HttpBody},
    http::HeaderMap,
    response::Response,
};
use base64::Engine;
use flate2::{write::GzEncoder, Compression};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, OnceLock},
};

type Compressed = Option<(Bytes, String)>;
type Slot = Arc<OnceLock<Compressed>>;
static CACHE: LazyLock<Mutex<VecDeque<(String, usize, Slot)>>> = LazyLock::new(Default::default);

// HTTP 和 WebSocket 共用压缩策略，只有 HTTP 表示需要 ETag 和缓存
pub(crate) fn gzip_if_smaller(data: &[u8]) -> Option<Bytes> {
    gzip_level(data, Compression::fast())
}

// 长会话与桌面初始化流的主要耗时在公网传输，使用中档压缩减少重复 JSON 字段。
pub(crate) fn gzip_balanced(data: &[u8]) -> Option<Bytes> {
    gzip_level(data, Compression::new(5))
}

fn gzip_level(data: &[u8], level: Compression) -> Option<Bytes> {
    let mut encoder = GzEncoder::new(Vec::new(), level);
    encoder.write_all(data).ok()?;
    let bytes = encoder.finish().ok()?;
    if bytes.len() >= data.len() {
        return None;
    }
    Some(bytes.into())
}

// 只在不可变脚本和样式首次协商时查看离线压缩结果。文件名基于实际修补后的内容，
// 读入和展开都受原文长度限制，损坏、过期或解码不一致时按正常速度即时压缩。
#[derive(Clone)]
pub(crate) struct StaticCache(pub PathBuf);

fn verified_brotli(directory: &Path, source: &[u8]) -> Option<Bytes> {
    let path = directory.join(format!("{}.br", crate::assets::fingerprint(source)));
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() >= source.len() as u64 {
        return None;
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(path)
        .ok()?
        .take(source.len() as u64)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() as u64 != meta.len() {
        return None;
    }
    let mut decoder = brotli::Decompressor::new(&data[..], 65536);
    let mut buffer = [0u8; 32768];
    let mut offset = 0;
    loop {
        let count = decoder.read(&mut buffer).ok()?;
        if count == 0 {
            break;
        }
        if source.get(offset..offset + count) != Some(&buffer[..count]) {
            return None;
        }
        offset += count;
    }
    drop(decoder);
    (offset == source.len()).then(|| Bytes::from(data))
}

// 大型、带指纹的客户端脚本可复用压缩结果。动态响应与实时消息仍用快速 gzip。
fn compress(data: &Bytes, coding: &str, cache: Option<&Path>) -> Compressed {
    let offline = cache
        .filter(|_| coding == "br")
        .and_then(|dir| verified_brotli(dir, data));
    let bytes = if let Some(output) = offline {
        output
    } else if coding == "br" {
        let mut encoder = brotli::CompressorWriter::new(Vec::new(), 65536, 4, 22);
        encoder.write_all(data).ok()?;
        let output = encoder.into_inner();
        if output.len() >= data.len() {
            return None;
        }
        Bytes::from(output)
    } else {
        gzip_if_smaller(data)?
    };
    let digest = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes));
    Some((bytes, format!("\"{digest}\"")))
}

fn cached_slot(tag: &str, len: usize) -> Slot {
    let mut cache = CACHE.lock().unwrap();
    if let Some(i) = cache.iter().position(|entry| entry.0 == tag) {
        let entry = cache.remove(i).unwrap();
        let slot = entry.2.clone();
        cache.push_back(entry);
        return slot;
    }
    let slot = Slot::default();
    // 按原文长度预留空间；只缓存更小的压缩结果，压缩进行中也计入配额。
    if len <= 16 << 20 {
        let mut used = cache.iter().map(|e| e.1).sum::<usize>() + len;
        while used > 64 << 20 {
            used -= cache.pop_front().unwrap().1;
        }
        cache.push_back((tag.to_owned(), len, slot.clone()));
    }
    slot
}

fn select_coding(headers: &HeaderMap, large_asset: bool) -> Option<&'static str> {
    let (mut br, mut gzip, mut wildcard, mut identity) = (None, None, None, None);
    for item in headers
        .get_all("accept-encoding")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
    {
        let mut parts = item.trim().split(';');
        let name = parts.next().unwrap_or("").trim();
        let weight = parts
            .find_map(|p| {
                let (k, v) = p.trim().split_once('=')?;
                k.trim().eq_ignore_ascii_case("q").then(|| {
                    v.trim()
                        .parse::<f32>()
                        .ok()
                        .filter(|q| (0.0..=1.0).contains(q))
                        .unwrap_or(0.0)
                })
            })
            .unwrap_or(1.0);
        if name.eq_ignore_ascii_case("br") {
            br = Some(weight);
        } else if name.eq_ignore_ascii_case("gzip") {
            gzip = Some(weight);
        } else if name == "*" {
            wildcard = Some(weight);
        } else if name.eq_ignore_ascii_case("identity") {
            identity = Some(weight);
        }
    }
    let gzip = gzip.or(wildcard).unwrap_or(0.0);
    let identity = identity.unwrap_or(0.0);
    // 只给明确声明 br 的客户端发 Brotli，拒绝或不支持时走原来的协商流程。
    if large_asset && br.is_some_and(|q| q > 0.0 && q >= gzip && q >= identity) {
        Some("br")
    } else {
        (gzip > 0.0 && gzip >= identity).then_some("gzip")
    }
}

pub async fn negotiate(mut res: Response, headers: &HeaderMap, precompressed: bool) -> Response {
    if res.status() != 200 {
        return res;
    }
    let mime = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    let text = mime.starts_with("text/")
        || mime.ends_with("+json")
        || matches!(
            mime,
            "application/json" | "application/javascript" | "image/svg+xml"
        );
    let len = res.body().size_hint().exact();
    if !precompressed
        && text
        && len.is_some_and(|n| n >= 1024)
        && !res.headers().contains_key("content-encoding")
    {
        res.headers_mut()
            .append("vary", "Accept-Encoding".parse().unwrap());
        let cache = res.extensions_mut().remove::<StaticCache>();
        let min_size = if cache.is_some() { 100000 } else { 131072 };
        let large_asset = res.headers().contains_key("etag")
            && len.is_some_and(|n| (min_size..=16777216).contains(&n));
        if let Some(coding) = select_coding(headers, large_asset) {
            let tag = res
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            // 此分支只处理具有确定长度的缓冲正文，流式下载走原有响应路径。
            let body = std::mem::take(res.body_mut());
            let Ok(bytes) = to_bytes(body, usize::MAX).await else {
                return axum::http::Response::builder()
                    .status(500)
                    .body(Body::empty())
                    .unwrap();
            };
            // 同一个 ETag 对应多种编码，缓存也要按编码隔离。
            let slot = tag
                .as_deref()
                .map(|tag| cached_slot(&format!("{coding}:{tag}"), bytes.len()));
            let encoded = if let Some(ready) = slot.as_ref().and_then(|slot| slot.get()) {
                ready.clone()
            } else {
                let source = bytes.clone();
                tokio::task::spawn_blocking(move || match slot {
                    Some(slot) => slot
                        .get_or_init(|| {
                            compress(&source, coding, cache.as_ref().map(|c| c.0.as_path()))
                        })
                        .clone(),
                    None => compress(&source, coding, None),
                })
                .await
                .ok()
                .flatten()
            };
            if let Some((compressed, digest)) = encoded {
                res.headers_mut()
                    .insert("content-encoding", coding.parse().unwrap());
                if res.headers().contains_key("etag") {
                    res.headers_mut().insert("etag", digest.parse().unwrap());
                }
                res.headers_mut().remove("content-length");
                *res.body_mut() = Body::from(compressed);
            } else {
                *res.body_mut() = Body::from(bytes);
            }
        }
    }
    // 压缩版与未压缩表示的强 ETag 不同，304 同样携带协商与缓存字段。
    if let Some(tag) = res.headers().get("etag").and_then(|v| v.to_str().ok()) {
        if headers
            .get_all("if-none-match")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|s| s.split(','))
            .map(str::trim)
            .any(|v| v == "*" || v.trim_start_matches("W/") == tag)
        {
            *res.status_mut() = axum::http::StatusCode::NOT_MODIFIED;
            res.headers_mut().remove("content-length");
            *res.body_mut() = Body::empty();
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    fn sample() -> Response {
        Response::builder()
            .header("content-type", "text/javascript")
            .header("etag", "\"v1\"")
            .body(Body::from("example();".repeat(800)))
            .unwrap()
    }
    #[test]
    fn offline_brotli_checks_full_uncompressed_content() {
        // 交换同长度文件、截断或长度超限时必须回退，不能用错误内容污染长期浏览器缓存。
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let source = Bytes::from("test value".repeat(16000));
        let file = dir.join(format!("{}.br", crate::assets::fingerprint(&source)));
        assert!(verified_brotli(&dir, &source).is_none());
        let (good, _) = compress(&source, "br", None).unwrap();
        std::fs::write(&file, &good).unwrap();
        assert_eq!(verified_brotli(&dir, &source).unwrap(), good);
        for wrong in [
            Bytes::from("test valuf".repeat(16000)),
            Bytes::from("test value".repeat(16001)),
            Bytes::from("test value".repeat(15999)),
        ] {
            let (bad, _) = compress(&wrong, "br", None).unwrap();
            std::fs::write(&file, bad).unwrap();
            assert!(verified_brotli(&dir, &source).is_none());
        }
        std::fs::write(&file, &good[..good.len() / 2]).unwrap();
        assert!(verified_brotli(&dir, &source).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[tokio::test]
    async fn static_asset_variants_round_trip_and_cache_independently() {
        let source = "function run() { return 1; }".repeat(12000);
        let large = || {
            Response::builder()
                .header("content-type", "text/javascript")
                .header("etag", "\"big-test\"")
                .body(Body::from(source.clone()))
                .unwrap()
        };
        let mut h = HeaderMap::new();
        h.insert("accept-encoding", "gzip, br".parse().unwrap());
        let r = negotiate(large(), &h, false).await;
        assert_eq!(r.headers()["content-encoding"], "br");
        h.insert("if-none-match", r.headers()["etag"].clone());
        let data = to_bytes(r.into_body(), source.len()).await.unwrap();
        let mut decoded = String::new();
        brotli::Decompressor::new(&data[..], 8192)
            .read_to_string(&mut decoded)
            .unwrap();
        assert_eq!(decoded, source);
        assert_eq!(negotiate(large(), &h, false).await.status(), 304);
        for enc in ["gzip", "br;q=0, gzip", "gzip;q=1.0, BR;q=0.5"] {
            h.insert("accept-encoding", enc.parse().unwrap());
            let r = negotiate(large(), &h, false).await;
            assert_eq!(r.status(), 200);
            assert_eq!(r.headers()["content-encoding"], "gzip");
            assert_ne!(r.headers()["etag"], h["if-none-match"]);
            let data = to_bytes(r.into_body(), source.len()).await.unwrap();
            let mut decoded = String::new();
            flate2::read::GzDecoder::new(&data[..])
                .read_to_string(&mut decoded)
                .unwrap();
            assert_eq!(decoded, source);
        }
        h.insert(
            "accept-encoding",
            "identity, br;q=0.3, gzip;q=0".parse().unwrap(),
        );
        assert!(!negotiate(large(), &h, false)
            .await
            .headers()
            .contains_key("content-encoding"));
    }
    #[tokio::test]
    async fn gzip_validators_follow_selected_representation() {
        let mut h = HeaderMap::new();
        h.insert("accept-encoding", "br, gzip".parse().unwrap());
        h.insert("if-none-match", "\"v1\"".parse().unwrap());
        let r = negotiate(sample(), &h, false).await;
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()["vary"], "Accept-Encoding");
        assert_eq!(r.headers()["content-encoding"], "gzip");
        let tag = r.headers()["etag"].clone();
        let bytes = to_bytes(r.into_body(), 8192).await.unwrap();
        let mut decoded = String::new();
        flate2::read::GzDecoder::new(&bytes[..])
            .read_to_string(&mut decoded)
            .unwrap();
        assert_eq!(decoded, "example();".repeat(800));
        h.insert("if-none-match", tag);
        let cached = negotiate(sample(), &h, false).await;
        assert_eq!(cached.status(), 304);
        assert!(to_bytes(cached.into_body(), 1).await.unwrap().is_empty());
        // 显式禁用 gzip 优先于通配符，旧压缩版标签不能校验未压缩表示。
        h.insert("accept-encoding", "gzip;q=0, *;q=1".parse().unwrap());
        let identity = negotiate(sample(), &h, false).await;
        assert_eq!(identity.status(), 200);
        assert_eq!(identity.headers()["etag"], "\"v1\"");
        assert!(!identity.headers().contains_key("content-encoding"));
        h.insert("accept-encoding", "gzip".parse().unwrap());
        assert!(!negotiate(sample(), &h, true)
            .await
            .headers()
            .contains_key("content-encoding"));
    }
}
