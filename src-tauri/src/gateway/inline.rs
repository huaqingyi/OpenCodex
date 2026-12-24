//! 仅允许明确支持的文件格式在浏览器内查看。网页使用无同源权限的沙盒。
use super::http::{error_response, response};
use crate::{
    error::{err, Result},
    locale::Locale,
};
use axum::{body::Body, http::HeaderMap, response::Response};
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

fn mime(file: &Path) -> Option<&'static str> {
    Some(
        match file.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "avif" => "image/avif",
            "mp4" | "m4v" => "video/mp4",
            "webm" => "video/webm",
            "mov" => "video/quicktime",
            "mp3" => "audio/mpeg",
            "m4a" => "audio/mp4",
            "wav" => "audio/wav",
            "ogg" => "audio/ogg",
            "html" | "htm" => "text/html; charset=utf-8",
            "txt" | "json" | "md" | "csv" | "js" | "mjs" | "ts" | "tsx" | "jsx" | "css" | "rs"
            | "py" | "log" | "yaml" | "yml" | "toml" | "xml" | "svg" => "text/plain; charset=utf-8",
            _ => return None,
        },
    )
}

// 单段 Range 覆盖视频拖动、续传和尾部元数据探测，避免大文件全部进入内存。
fn range(raw: &str, size: u64) -> Option<(u64, u64)> {
    let (a, b) = raw.strip_prefix("bytes=")?.split_once('-')?;
    let end = size.checked_sub(1)?;
    let (start, finish) = if a.is_empty() {
        (size.saturating_sub(b.parse().ok()?), end)
    } else {
        (
            a.parse().ok()?,
            if b.is_empty() {
                end
            } else {
                end.min(b.parse().ok()?)
            },
        )
    };
    (start <= finish).then_some((start, finish))
}

pub(super) async fn read(
    path: &Path,
    headers: &HeaderMap,
    head: bool,
    locale: Locale,
) -> Result<Response> {
    let Some(kind) = mime(path) else {
        return Ok(error_response(
            415,
            locale.text("gateway.files.errors.typeMismatch"),
        ));
    };
    let mut file = tokio::fs::File::open(path).await.map_err(err)?;
    let size = file.metadata().await.map_err(err)?.len();
    let (status, length, content_range) = if let Some(value) = headers.get("range") {
        let Some((start, end)) = value.to_str().ok().and_then(|s| range(s, size)) else {
            let mut res = response(416, kind, Body::empty());
            res.headers_mut()
                .insert("content-range", format!("bytes */{size}").parse().unwrap());
            return Ok(res);
        };
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(err)?;
        (
            206,
            end - start + 1,
            Some(format!("bytes {start}-{end}/{size}")),
        )
    } else {
        (200, size, None)
    };
    let body = if head {
        Body::empty()
    } else {
        Body::from_stream(tokio_util::io::ReaderStream::with_capacity(
            file.take(length),
            128 * 1024,
        ))
    };
    let mut res = response(status, kind, body);
    let h = res.headers_mut();
    h.insert("content-length", length.into());
    h.insert("accept-ranges", "bytes".parse().unwrap());
    if let Some(value) = content_range {
        h.insert("content-range", value.parse().unwrap());
    }
    h.insert("content-disposition", "inline".parse().unwrap());
    h.insert(
        "cross-origin-resource-policy",
        "same-origin".parse().unwrap(),
    );
    // 独立 HTML 可执行随文件内嵌的交互代码，不能访问网关、外网、存储或父窗口。
    if kind.starts_with("text/") {
        h.insert("content-security-policy",concat!("sandbox allow-scripts; default-src 'none'; base-uri 'none'; ",
            "frame-ancestors 'none'; form-action 'none'; script-src 'unsafe-inline' blob:; ",
            "img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline'; ",
            "connect-src data: blob:; worker-src blob:").parse().unwrap());
    }
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn video_ranges() {
        assert_eq!(range("bytes=-30", 20), Some((0, 19)));
        assert_eq!(range("bytes=2-", 20), Some((2, 19)));
        assert_eq!(range("bytes=1-21", 20), Some((1, 19)));
        for invalid in ["bytes=20-", "bytes=9-1", "bytes=0-1,3-5", "bytes=-0"] {
            assert_eq!(range(invalid, 20), None);
        }
        assert_eq!(range("bytes=0-", 0), None);
    }
}
