//! 单次连接固定到白名单里的回环端口。保留流式响应和开发服务器的 WebSocket 热更新。
use super::header;
use crate::{config::Preview, locale::Locale};
use axum::{
    body::Body,
    http::{HeaderMap, Request, Uri, Version},
    response::Response,
};
use hyper::{client::conn::http1, upgrade};
use hyper_util::rt::TokioIo;
use std::time::Duration;
use tokio::{net::TcpStream, sync::watch, time::timeout};

fn clean(headers: &mut HeaderMap, ws: bool, request: bool) {
    let connection: Vec<_> = headers
        .get_all("connection")
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(','))
        .map(|h| h.trim().to_ascii_lowercase())
        .collect();
    for key in connection {
        headers.remove(key);
    }
    for key in [
        "connection",
        "upgrade",
        "proxy-connection",
        "keep-alive",
        "te",
        "trailer",
        "transfer-encoding",
        "proxy-authorization",
        "proxy-authenticate",
        "cookie",
        "authorization",
        "set-cookie",
        "forwarded",
        "x-real-ip",
        "referer",
        "clear-site-data",
        "alt-svc",
        "www-authenticate",
        "service-worker-allowed",
        "access-control-allow-origin",
        "access-control-allow-credentials",
        "refresh",
    ] {
        headers.remove(key);
    }
    let remove: Vec<_> = headers
        .keys()
        .filter(|key| key.as_str().starts_with("x-forwarded-") || key.as_str().starts_with("x-oc-"))
        .cloned()
        .collect();
    for key in remove {
        headers.remove(key);
    }
    if ws {
        headers.insert("connection", "Upgrade".parse().unwrap());
        headers.insert("upgrade", "websocket".parse().unwrap());
    } else if request {
        headers.insert("connection", "close".parse().unwrap());
    }
}

fn rewrite_location(h: &mut HeaderMap, port: u16, origin: &str) {
    let location = header(h, "location");
    if location.is_empty() {
        return;
    }
    // 开发服务常把登录或缺少尾斜线的地址重定向回 localhost。
    let Ok(base) = url::Url::parse(origin) else {
        return;
    };
    let Ok(url) = base.join(location) else {
        h.remove("location");
        return;
    };
    if matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        && url.port() == Some(port)
    {
        let new = format!("{}{}", origin, &url[url::Position::BeforePath..]);
        if let Ok(value) = new.parse() {
            h.insert("location", value);
        }
    } else if url.origin() != base.origin() {
        h.remove("location");
    }
}

pub(super) async fn forward(
    mut req: Request<Body>,
    p: &Preview,
    origin: String,
    mut stop: watch::Receiver<()>,
    locale: Locale,
) -> Response {
    let fail = |code, id| {
        super::response(
            code,
            "text/plain; charset=utf-8",
            locale.text(id).to_owned(),
        )
    };
    let headers = req.headers();
    let ws = header(headers, "upgrade").eq_ignore_ascii_case("websocket");
    let same = header(headers, "origin") == origin;
    if !(matches!(
        req.method().as_str(),
        "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"
    )) || (!same
        && (headers.contains_key("origin")
            || ws
            || !matches!(req.method().as_str(), "GET" | "HEAD")))
        || (headers.contains_key("upgrade") && (!ws || req.method() != "GET"))
        || header(headers, "sec-fetch-site") == "cross-site"
            && !matches!(header(headers, "sec-fetch-mode"), "navigate" | "")
        || headers.contains_key("service-worker")
        || header(headers, "sec-fetch-dest") == "serviceworker"
        || req.uri().authority().is_some()
        || req.uri().path().starts_with("//")
    {
        return fail(403, "gateway.preview.denied");
    }
    let Ok(path) = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/")
        .parse::<Uri>()
    else {
        return fail(400, "gateway.preview.denied");
    };
    let client = ws.then(|| upgrade::on(&mut req));
    *req.uri_mut() = path;
    *req.version_mut() = Version::HTTP_11;
    let host = format!("127.0.0.1:{}", p.target);
    clean(req.headers_mut(), ws, true);
    req.headers_mut().insert("host", host.parse().unwrap());
    if same {
        req.headers_mut()
            .insert("origin", format!("http://{host}").parse().unwrap());
    }
    let Ok(Ok(stream)) = timeout(
        Duration::from_secs(4),
        TcpStream::connect(("127.0.0.1", p.target)),
    )
    .await
    else {
        return fail(502, "gateway.preview.unavailable");
    };
    let Ok((mut sender, conn)) = http1::handshake(TokioIo::new(stream)).await else {
        return fail(502, "gateway.preview.unavailable");
    };
    let mut cancel = stop.clone();
    tokio::spawn(async move {
        tokio::select! {
            _=cancel.changed()=>{},
            _=conn.with_upgrades()=>{}
        }
    });
    let Ok(Ok(mut res)) = timeout(Duration::from_secs(30), sender.send_request(req)).await else {
        return fail(502, "gateway.preview.unavailable");
    };
    let upgraded = res.status() == 101;
    if upgraded {
        let Some(client) = client else {
            return fail(502, "gateway.preview.unavailable");
        };
        if !header(res.headers(), "upgrade").eq_ignore_ascii_case("websocket") {
            return fail(502, "gateway.preview.unavailable");
        }
        let server = upgrade::on(&mut res);
        tokio::spawn(async move {
            // 一旦设备被踢下线，已建立的双向流也要结束。
            tokio::select! {
                _=stop.changed()=>{},
                _=async move{
                    if let Ok((client,server))=tokio::try_join!(client,server) {
                        let _=tokio::io::copy_bidirectional(&mut TokioIo::new(client),&mut TokioIo::new(server)).await;
                    }
                }=>{}
            }
        });
    }
    let (mut parts, body) = res.into_parts();
    let h = &mut parts.headers;
    clean(h, upgraded, false);
    rewrite_location(h, p.target, &origin);
    h.insert("referrer-policy", "no-referrer".parse().unwrap());
    h.insert("cache-control", "private, no-store".parse().unwrap());
    h.insert("x-content-type-options", "nosniff".parse().unwrap());
    h.append(
        "content-security-policy",
        "frame-ancestors 'none'".parse().unwrap(),
    );
    Response::from_parts(parts, Body::new(body))
}
