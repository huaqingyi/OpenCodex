//! HTTP 参数、认证与资源响应；路由判断顺序保持不变。
use super::bootstrap::{adapt_web_script, application_html, module_resource, BROWSER, STARTUP};
use super::files::{download, file_action};
use super::Gateway;
use crate::{
    assets::{policy, Asset, Policy},
    enhancements::token_usage::UsageQuery,
    error::{err, Error, Result},
    locale::Locale,
};
use axum::{
    body::{to_bytes, Body},
    extract::{ConnectInfo, State},
    http::{HeaderMap, Request},
    response::Response,
};
use serde_json::{json, Value};
use std::{collections::HashMap, net::SocketAddr, sync::Arc};
pub(super) fn response(status: u16, kind: &str, bytes: impl Into<Body>) -> Response {
    Response::builder()
        .status(status)
        .header("Content-Type", kind)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .body(bytes.into())
        .unwrap()
}
// 先经过实例认证，再按当前内容的 ETag 返回实体或 304。
pub(super) fn asset_response(asset: Asset, policy: Policy) -> Response {
    let Some(tag) = asset.tag else {
        return response(asset.status, &asset.kind, asset.bytes);
    };
    let mut res = response(asset.status, &asset.kind, asset.bytes);
    res.headers_mut().insert("etag", tag.parse().unwrap());
    res.headers_mut().insert(
        "cache-control",
        if policy == Policy::Immutable {
            "private, max-age=31536000, immutable"
        } else {
            "private, no-cache"
        }
        .parse()
        .unwrap(),
    );
    res
}
pub(super) fn json_response(status: u16, value: Value) -> Response {
    response(status, "application/json", value.to_string())
}
pub(super) fn error_response(status: u16, message: &str) -> Response {
    json_response(status, json!({"error":message}))
}
pub(super) fn gateway_page(
    g: &Gateway,
    locale: Locale,
    template: &str,
    labels: &[(&str, &str)],
) -> Response {
    let localized = labels.iter().fold(
        template.replace("{{LANG}}", locale.tag()),
        |html, &(token, label)| html.replace(token, label),
    );
    // 先替换内置文案，再把实例名称作为转义后的 HTML 文本插入。
    let name = g
        .instance
        .display_name(locale)
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;");
    let mut page = response(
        200,
        "text/html; charset=utf-8",
        localized.replace("{{INSTANCE_NAME}}", &name),
    );
    page.headers_mut().insert(
        "content-language",
        axum::http::HeaderValue::from_static(locale.tag()),
    );
    page
}
pub(super) fn origin(headers: &HeaderMap) -> bool {
    let host = headers.get("host").and_then(|h| h.to_str().ok());
    let source = headers
        .get("origin")
        .and_then(|h| h.to_str().ok())
        .and_then(|v| url::Url::parse(v).ok());
    source.is_some_and(|u| {
        ["http", "https"].contains(&u.scheme())
            && host == Some(&u[url::Position::BeforeHost..url::Position::AfterPort])
    })
}
pub(super) fn query(uri: &axum::http::Uri) -> HashMap<String, String> {
    url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
        .into_owned()
        .collect()
}
pub(super) fn client(query: &HashMap<String, String>) -> Result<String> {
    let id = query
        .get("client")
        .ok_or(Error::message("gateway.sessions.errors.clientIdMissing"))?;
    uuid::Uuid::parse_str(id).map_err(err)?;
    Ok(id.clone())
}
pub(super) fn empty() -> Value {
    json!({"value":{"atom":"void"},"table":[]})
}
pub(super) async fn handle(
    State(g): State<Arc<Gateway>>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    request: Request<Body>,
) -> Response {
    let headers = request.headers().clone();
    let path = request.uri().path();
    let precompressed =
        path.ends_with(".codex-gzip") || path.ends_with(".gz") || path.ends_with(".br");
    // 仅允许已识别的桌面静态 JS/CSS 使用离线缓存。动态引导和用户文件不查磁盘。
    let offline = (request.method() == "GET"
        && (path.ends_with(".js") || path.ends_with(".css"))
        && policy(module_resource(path)) == Policy::Immutable)
        .then(|| crate::encoding::StaticCache(g.root.join("static-br-v1")));
    let locale = g.locale().await;
    let mut result = match dispatch(g, address, request, locale).await {
        Ok(r) => r,
        Err(error) => error_response(502, &error.localized(locale)),
    };
    if let Some(cache) = offline.filter(|_| result.headers().contains_key("etag")) {
        result.extensions_mut().insert(cache);
    }
    crate::encoding::negotiate(result, &headers, precompressed).await
}
async fn dispatch(
    g: Arc<Gateway>,
    address: SocketAddr,
    request: Request<Body>,
    locale: Locale,
) -> Result<Response> {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    // 会话直链与首页共用登录页和应用入口，静态资源仍按原路径加载。
    let conversation = path.strip_prefix("/c/").filter(|id| {
        !id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    });
    let previews = path == "/oc/previews" && !g.instance.private_access.previews.is_empty();
    let entry = conversation.is_some() || path == "/" || path == "/index.html";
    let resource = request
        .uri()
        .path_and_query()
        .map(|v| v.as_str())
        .unwrap_or("/")
        .to_string();
    let q = query(request.uri());
    let headers = request.headers().clone();
    if path == "/oc/health" {
        return Ok(json_response(
            200,
            json!({"ready":g.fixture||g.attachment.live.read().await.is_some()}),
        ));
    }
    if path == "/oc/brand.png" {
        // 登录页和会话页共用站点图标，避免每次导航重复下载。
        let mut icon = response(
            200,
            "image/png",
            include_bytes!("../../../gateway/pages/brand.png").as_slice(),
        );
        icon.headers_mut()
            .insert("cache-control", "private, max-age=86400".parse().unwrap());
        return Ok(icon);
    }
    if path == "/oc/login.js" {
        return Ok(response(
            200,
            "text/javascript",
            include_str!("../../../gateway/pages/login.js"),
        ));
    }
    if !matches!(method.as_str(), "GET" | "HEAD")
        && (!origin(&headers) || !g.valid_scheme(&headers))
    {
        return Ok(error_response(
            403,
            locale.text("gateway.http.errors.originMismatch"),
        ));
    }
    if path == "/oc/login" && method == "POST" {
        let data = to_bytes(request.into_body(), 4096).await.map_err(err)?;
        let value: Value = serde_json::from_slice(&data).map_err(err)?;
        let password = value["password"].as_str().unwrap_or("").to_string();
        let auth = g.clone();
        let client_address = g.client_address(&headers, address);
        let key = tokio::task::spawn_blocking(move || {
            auth.auth.blocking_lock().login(&password, client_address)
        })
        .await
        .map_err(err)?;
        return Ok(match key {
            Ok(key) => {
                let mut r = json_response(200, json!({"ok":true}));
                let secure = headers
                    .get("origin")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.starts_with("https://"));
                r.headers_mut().insert(
                    "set-cookie",
                    format!(
                        "{}={key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800{}",
                        g.cookie_name(&headers),
                        if secure { "; Secure" } else { "" }
                    )
                    .parse()
                    .unwrap(),
                );
                r
            }
            Err(error) => error_response(401, &error.localized(locale)),
        });
    }
    let Some(session) = g.session(&headers).await else {
        return Ok(
            if method == "GET" && (entry || previews || path == "/oc/history") {
                gateway_page(
                    &g,
                    locale,
                    include_str!("../../../gateway/pages/login.html"),
                    &[
                        ("{{ACCESS}}", locale.text("gateway.auth.page.title")),
                        ("{{PASSWORD}}", locale.text("gateway.auth.page.password")),
                        (
                            "{{PASSWORD_PROMPT}}",
                            locale.text("gateway.auth.page.passwordPrompt"),
                        ),
                        ("{{CONNECT}}", locale.text("gateway.auth.page.connect")),
                        ("{{SIGNING_IN}}", locale.text("gateway.auth.page.signingIn")),
                        (
                            "{{SIGN_IN_FAILED}}",
                            locale.text("gateway.auth.page.signInFailed"),
                        ),
                        ("{{FOOTNOTE}}", locale.text("gateway.auth.page.footnote")),
                    ],
                )
            } else {
                error_response(401, locale.text("gateway.auth.errors.sessionExpired"))
            },
        );
    };
    // 只读入口也要求有效的当前实例会话，沿用所有 POST 的来源检查。
    if matches!(
        path.as_str(),
        "/oc/history" | "/oc/history.js" | "/oc/history/read" | "/oc/history/release-idle"
    ) {
        return Ok(super::history::serve(&g, request, locale, &session).await);
    }
    if previews && method == "GET" {
        return Ok(super::preview::listing(&g, locale).await);
    }
    if path == "/oc/preview" && method == "POST" {
        return super::preview::issue(&g, &session, request, locale).await;
    }
    if path == "/oc/logout" && method == "POST" {
        g.auth.lock().await.revoke(&session.owner);
        g.attachment.forget_history(&session.owner).await;
        g.previews.lock().await.remove(&session.owner);
        g.end_owner(&session.owner, "Logged out").await;
        let mut r = json_response(200, json!({"ok":true}));
        r.headers_mut().insert(
            "set-cookie",
            format!(
                "{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0{}",
                g.cookie_name(&headers),
                if g.remote_host(&headers) {
                    "; Secure"
                } else {
                    ""
                }
            )
            .parse()
            .unwrap(),
        );
        return Ok(r);
    }
    // 片段脚本只在独立的不透明来源中执行，主应用的 CSP 保持不变。
    if path == "/oc/fragment-frame" && method == "GET" {
        let mut frame = response(
            200,
            "text/html; charset=utf-8",
            include_str!("../../../gateway/pages/fragment.html"),
        );
        frame.headers_mut().insert(
            "content-security-policy",
            concat!(
                "sandbox allow-scripts; default-src 'none'; base-uri 'none'; ",
                "frame-ancestors 'self'; form-action 'none'; style-src 'unsafe-inline'; ",
                // 历史图表按版本导入官方绘图库，仅允许隔离页加载图表目录中的脚本。
                "script-src 'unsafe-inline' https://persistent.oaistatic.com/plugins/visualize/charts/; ",
                "img-src data: blob:; font-src data:"
            )
            .parse()
            .unwrap(),
        );
        return Ok(frame);
    }
    if let Some(version) = path.strip_prefix("/oc/prices/") {
        if method == "GET" && g.settings.read().await["enhancements"]["tokenUsage"] == true {
            if let Some(snapshot) = g.prices.snapshot().filter(|p| p.version() == version) {
                // 只有指纹与当前快照相同才允许缓存，普通 JSON 仍保持 no-store。
                let asset = Asset {
                    status: 200,
                    kind: "application/json".into(),
                    bytes: serde_json::to_vec(&*snapshot).map_err(err)?.into(),
                    tag: Some(format!("\"{version}\"")),
                };
                return Ok(asset_response(asset, Policy::Immutable));
            }
        }
        return Ok(json_response(404, json!({"unavailable":true})));
    }
    if path == "/oc/settings" {
        return Ok(json_response(200, g.settings.read().await.clone()));
    }
    if path == "/oc/status" {
        let mut status = g.attachment.status(locale).await;
        status["locale"] = json!(locale.tag());
        return Ok(json_response(200, status));
    }
    // 仅开放选路操作，分类模型和档位由宿主配置决定。
    if path == "/oc/select-route" && method == "POST" {
        if g.settings.read().await["enhancements"]["smartRouting"] != true {
            return Ok(json_response(200, Value::Null));
        }
        let data = to_bytes(request.into_body(), 1024 * 1024)
            .await
            .map_err(err)?;
        let query: Value = serde_json::from_slice(&data).map_err(err)?;
        return Ok(json_response(200, g.attachment.select_route(query).await?));
    }
    if path == "/oc/token-usage" && method == "POST" {
        // 认证后的网页只按会话和轮次查询统计数字，日志内容留在宿主。
        let data = to_bytes(request.into_body(), 8192).await.map_err(err)?;
        let query: UsageQuery = serde_json::from_slice(&data).map_err(err)?;
        if g.settings.read().await["enhancements"][query.setting()] != true {
            return Ok(json_response(200, json!({})));
        }
        return Ok(json_response(200, g.usage.read(query).await?));
    }
    if path == "/oc/ipc" && method == "POST" {
        let id = client(&q)?;
        if let Err(error) = g.claim(&id, &session).await {
            return Ok(error_response(403, &error.localized(locale)));
        }
        let bytes = to_bytes(request.into_body(), 32 * 1024 * 1024)
            .await
            .map_err(err)?;
        let mut frame: Value = serde_json::from_slice(&bytes).map_err(err)?;
        if frame["op"] != "ipc" {
            return Err(Error::message("gateway.http.errors.invalidSyncRequest"));
        }
        frame["client"] = json!(id);
        return Ok(json_response(200, json!({"value":g.native(frame).await?})));
    }
    if path.starts_with("/oc/files/") && method == "POST" {
        let id = client(&q)?;
        g.active(&id, &session).await?;
        let bytes = to_bytes(request.into_body(), 32 * 1024 * 1024)
            .await
            .map_err(err)?;
        let value = file_action(&g, &session, id, &q, &path[10..], bytes).await?;
        return Ok(json_response(200, value));
    }
    if let Some(key) = path.strip_prefix("/oc/download/") {
        let inline = (q.contains_key("view") && matches!(method.as_str(), "GET" | "HEAD"))
            .then_some((&headers, method == "HEAD"));
        return download(&g, &session, key, inline, locale).await;
    }
    if method == "GET" {
        for script in [&*STARTUP, &*BROWSER] {
            if path == script.path {
                return Ok(asset_response(
                    Asset::new(
                        200,
                        "text/javascript; charset=utf-8".into(),
                        script.source.into(),
                        Policy::Immutable,
                    ),
                    Policy::Immutable,
                ));
            }
        }
    }
    if path == "/oc/bootstrap.js" {
        return Ok(response(200, "text/javascript", g.bootstrap().await?));
    }
    if method != "GET" {
        return Ok(error_response(
            405,
            locale.text("gateway.http.errors.unsupportedRequest"),
        ));
    }
    if !g.fixture && g.attachment.live.read().await.is_none() {
        return Ok(gateway_page(
            &g,
            locale,
            include_str!("../../../gateway/pages/wait.html"),
            &[("{{CONNECTING}}", locale.text("gateway.wait.page.title"))],
        ));
    }
    let resource = module_resource(&resource);
    // 登录、路径和功能开关检查全部在查询前完成。普通资源和文件直链不触发会话读取。
    let history = entry
        && !g.fixture
        && !q.contains_key("oc_path")
        && g.settings.read().await["enhancements"]["historyReader"] == true;
    let mut preview = None;
    let (status, kind, mut bytes) = if g.fixture {
        (
            200,
            "text/html; charset=utf-8".to_string(),
            include_bytes!("../../../test/fixtures/browser.html").to_vec(),
        )
    } else {
        let r = if history {
            let (document, data) = tokio::join!(
                g.attachment.resource("/index.html"),
                super::history::initial(&g, conversation),
            );
            if let (Some(id), Some((_, true))) = (conversation, &data) {
                // 已知由其他窗口持有的直链先交给只读页面，避免重复 resume 失败。
                let mut redirect = response(303, "text/plain", "");
                redirect.headers_mut().insert(
                    "location",
                    format!("/oc/history#thread={id}").parse().unwrap(),
                );
                return Ok(redirect);
            }
            preview = data.map(|(html, _)| html);
            document?
        } else {
            g.attachment
                .resource(if entry { "/index.html" } else { resource })
                .await?
        };
        if !entry {
            if r.status == 200 && (path.ends_with(".js") || path.ends_with(".mjs")) {
                if let Some(source) = adapt_web_script(&r.bytes) {
                    // 包含规则版本和内容指纹的资源可长期缓存，规则变化会自动切换 URL。
                    let cache = if path.starts_with("/oc/modules/") {
                        policy(resource)
                    } else {
                        Policy::Revalidate
                    };
                    let asset = Asset::new(r.status, r.kind, source.into(), cache);
                    return Ok(asset_response(asset, cache));
                }
            }
            return Ok(asset_response(r, policy(resource)));
        }
        (r.status, r.kind, r.bytes.to_vec())
    };
    if entry {
        bytes = application_html(
            &String::from_utf8(bytes).map_err(err)?,
            conversation,
            locale,
            history,
            preview.as_deref(),
        )
        .into_bytes();
    }
    let mut page = response(status, &kind, bytes);
    // 跨来源的短效预览表单需要浏览器携带来源，路径和查询参数不进入 Referer。
    page.headers_mut()
        .insert("referrer-policy", "strict-origin".parse().unwrap());
    Ok(page)
}
