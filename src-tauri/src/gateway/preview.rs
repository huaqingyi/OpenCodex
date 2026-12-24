//! 网页端通过一次性表单把预览授权交给另一个来源，登录 Cookie 永不交给开发服务。
mod proxy;
#[cfg(test)]
mod tests;
use super::{
    http::{error_response, response},
    Gateway,
};
use crate::{
    auth::{now, token, Session},
    config::Preview,
    error::{err, Result},
    locale::Locale,
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderMap, Request},
    response::Response,
    Router,
};
use std::{collections::HashMap, future::IntoFuture, sync::Arc};
use tokio::{net::TcpListener, sync::watch, task::JoinHandle};

struct Pass {
    owner: String,
    listen: u16,
    origin: String,
    issuer: String,
    path: String,
    expires: u64,
}

#[derive(Default)]
pub(super) struct Access {
    passes: HashMap<String, Pass>,
    // 一个预览来源只获得自己对应端口的授权。断开原会话时关闭已升级的连接。
    grants: HashMap<String, Grant>,
}

struct Grant {
    owner: String,
    listen: u16,
    origin: String,
    expires: u64,
    stop: watch::Sender<()>,
}

impl Access {
    pub(super) fn sweep(&mut self) {
        self.passes.retain(|_, p| p.expires > now());
        self.grants.retain(|_, p| p.expires > now());
    }
    pub(super) fn remove(&mut self, owner: &str) {
        self.passes.retain(|_, p| p.owner != owner);
        self.grants.retain(|_, p| p.owner != owner);
    }
    pub(super) fn clear(&mut self) {
        self.passes.clear();
        self.grants.clear();
    }
}

const OPEN: &str = "/.opencodex/accept";

fn header<'a>(h: &'a HeaderMap, k: &str) -> &'a str {
    h.get(k).and_then(|v| v.to_str().ok()).unwrap_or_default()
}
fn cookie(p: &Preview) -> String {
    let prefix = if p.domain.is_empty() { "" } else { "__Host-" };
    format!("{prefix}oc_preview_{}", p.listen)
}
fn form(bytes: &[u8]) -> HashMap<String, String> {
    url::form_urlencoded::parse(bytes).into_owned().collect()
}
fn origins(g: &Gateway, p: &Preview) -> (String, String) {
    if p.domain.is_empty() {
        // 端口不能隔离 Cookie。本机调试时用两个不同的主机名。
        (
            format!("http://127.0.0.1:{}", g.instance.web_port),
            format!("http://localhost:{}", p.listen),
        )
    } else {
        (
            format!("https://{}", g.instance.private_access.domain),
            format!("https://{}", p.domain),
        )
    }
}
fn safe_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.starts_with(OPEN)
        && !path.contains('\\')
        && path.bytes().all(|b| b.is_ascii_graphic())
}

// 快速入口只展示已经配置的端口。登录后仍要本人点按，沿用聊天内的一次性授权。
pub(super) async fn listing(g: &Gateway, locale: Locale) -> Response {
    if g.settings.read().await["enhancements"]["privatePreview"] != true {
        return error_response(403, locale.text("gateway.preview.denied"));
    }
    let mut rows = String::new();
    for p in &g.instance.private_access.previews {
        let port = p.target;
        let label = locale.text("gateway.preview.open");
        rows.push_str(&format!(
            r#"<form action="/oc/preview" method="post"><input type="hidden" name="port" value="{port}"><input type="hidden" name="path" value="/"><button type="submit"><span>localhost:{port}</span><strong>{label} ↗</strong></button></form>"#
        ));
    }
    let mut page = super::http::gateway_page(
        g,
        locale,
        include_str!("../../../gateway/pages/previews.html"),
        &[
            ("{{TITLE}}", locale.text("gateway.preview.title")),
            ("{{DETAIL}}", locale.text("gateway.preview.detail")),
            ("{{CHATS}}", locale.text("gateway.preview.chats")),
            ("{{ROWS}}", &rows),
        ],
    );
    // 浏览器跨站换票只需 Origin。列表没有脚本，也不接受 URL 中的目标参数。
    let h = page.headers_mut();
    h.insert("referrer-policy", "strict-origin".parse().unwrap());
    h.insert("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'".parse().unwrap());
    page
}

pub(super) async fn issue(
    g: &Gateway,
    session: &Session,
    request: Request<Body>,
    locale: Locale,
) -> Result<Response> {
    let denied = || error_response(403, locale.text("gateway.preview.denied"));
    let issuer = header(request.headers(), "origin").to_string();
    let fields = form(&to_bytes(request.into_body(), 16384).await.map_err(err)?);
    let port = fields.get("port").and_then(|s| s.parse::<u16>().ok());
    let Some(p) = g
        .instance
        .private_access
        .previews
        .iter()
        .find(|p| Some(p.target) == port)
    else {
        return Ok(denied());
    };
    let (source, origin) = origins(g, p);
    let Some(path) = fields.get("path").filter(|s| safe_path(s)) else {
        return Ok(denied());
    };
    if source != issuer || g.settings.read().await["enhancements"]["privatePreview"] != true {
        return Ok(denied());
    }
    let key = token();
    {
        let mut access = g.previews.lock().await;
        access.sweep();
        if access.passes.len() >= 128 {
            return Ok(denied());
        }
        access.passes.insert(
            key.clone(),
            Pass {
                owner: session.owner.clone(),
                listen: p.listen,
                origin: origin.clone(),
                issuer,
                path: path.clone(),
                expires: (now() + 30).min(session.expires),
            },
        );
    }
    // 只将本地校验过的主机名和随机值写入中间页。跳转路径保留在服务端。
    let nonce = token();
    let mut page = response(
        200,
        "text/html; charset=utf-8",
        format!(
            r#"<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><form method="post" action="{origin}{OPEN}"><input type="hidden" name="ticket" value="{key}"><noscript><button>Open preview</button></noscript></form><script nonce="{nonce}">document.forms[0].submit()</script>"#
        ),
    );
    page.headers_mut()
        .insert("referrer-policy", "strict-origin".parse().unwrap());
    page.headers_mut().insert("content-security-policy",
        format!("default-src 'none'; script-src 'nonce-{nonce}'; form-action {origin}; base-uri 'none'; frame-ancestors 'none'").parse().map_err(err)?);
    Ok(page)
}

type PreviewState = (Arc<Gateway>, Preview);
async fn handle(State((g, p)): State<PreviewState>, req: Request<Body>) -> Response {
    let locale = g.locale().await;
    let denied = || {
        response(
            403,
            "text/plain; charset=utf-8",
            locale.text("gateway.preview.denied").to_owned(),
        )
    };
    let (_, origin) = origins(&g, &p);
    if header(req.headers(), "host") != origin.split_once("://").unwrap().1
        || g.settings.read().await["enhancements"]["privatePreview"] != true
    {
        return denied();
    }
    let name = cookie(&p);
    if req.uri().path() == OPEN {
        if req.method() != "POST" {
            return denied();
        }
        let issuer = header(req.headers(), "origin").to_string();
        let Ok(bytes) = to_bytes(req.into_body(), 256).await else {
            return denied();
        };
        let fields = form(&bytes);
        let Some(key) = fields.get("ticket") else {
            return denied();
        };
        let mut access = g.previews.lock().await;
        access.sweep();
        let Some(pass) = access.passes.remove(key).filter(|pass| {
            pass.listen == p.listen && pass.issuer == issuer && pass.origin == origin
        }) else {
            return denied();
        };
        let Some(expires) = session_expiry(&g, &pass.owner).await else {
            return denied();
        };
        // 同一设备重复打开新标签时复用授权，使已有的热更新连接保持有效。
        let existing = access
            .grants
            .iter()
            .find(|(_, grant)| {
                grant.owner == pass.owner && grant.listen == p.listen && grant.origin == origin
            })
            .map(|(id, _)| id.clone());
        let id = existing.unwrap_or_else(token);
        access.grants.entry(id.clone()).or_insert_with(|| Grant {
            owner: pass.owner,
            origin,
            listen: p.listen,
            expires,
            stop: watch::channel(()).0,
        });
        let secure = if p.domain.is_empty() { "" } else { "; Secure" };
        return Response::builder()
            .status(303)
            .header("cache-control", "no-store")
            .header("referrer-policy", "no-referrer")
            .header("location", pass.path)
            .header(
                "set-cookie",
                format!(
                    "{name}={id}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{}",
                    expires.saturating_sub(now()),
                    secure
                ),
            )
            .body(Body::empty())
            .unwrap_or_else(|_| denied());
    }
    let Some(key) = header(req.headers(), "cookie")
        .split(';')
        .map(str::trim)
        .find_map(|v| v.strip_prefix(&format!("{name}=")))
    else {
        return denied();
    };
    let stop = {
        let access = g.previews.lock().await;
        let Some(grant) = access
            .grants
            .get(key)
            .filter(|v| v.listen == p.listen && v.origin == origin && v.expires > now())
        else {
            return denied();
        };
        if session_expiry(&g, &grant.owner).await.is_none() {
            return denied();
        }
        grant.stop.subscribe()
    };
    proxy::forward(req, &p, origin, stop, locale).await
}

async fn session_expiry(g: &Gateway, owner: &str) -> Option<u64> {
    g.auth
        .lock()
        .await
        .sessions
        .values()
        .find(|s| s.owner == owner && s.expires > now())
        .map(|s| s.expires)
}

// 先绑定所有本机端口再启动任务，端口冲突时不留下部分运行的服务。
pub(super) async fn bind(g: &Arc<Gateway>) -> Result<Vec<(TcpListener, Router)>> {
    let mut servers = Vec::new();
    for p in &g.instance.private_access.previews {
        if p.target == g.instance.port
            || p.target == g.instance.web_port
            || matches!(p.target, 9222 | 9229 | 9333 | 19334)
        {
            return Err(crate::error::Error::message(
                "config.errors.invalidPrivateAccess",
            ));
        }
        let listener = TcpListener::bind(("127.0.0.1", p.listen))
            .await
            .map_err(err)?;
        let router = Router::new()
            .fallback(handle)
            .with_state((g.clone(), p.clone()));
        servers.push((listener, router));
    }
    Ok(servers)
}

pub(super) fn serve(
    (listener, router): (TcpListener, Router),
    mut stop: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        tokio::select! {
            _ = stop.changed()=>{},
            _ = axum::serve(listener,router).into_future()=>{}
        }
    })
}
