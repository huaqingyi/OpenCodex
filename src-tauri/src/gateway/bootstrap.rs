//! 将浏览器运行时与本机 preload 按原顺序装配。
use super::Gateway;
use crate::error::{Error, Result};
use regex::bytes::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

const WEB_PATCHES: &str = include_str!("../../../dist/web-patches.json");

// 模块按入口所在目录解析相对导入。规则变化时整条导入链切换地址，
// 让浏览器避开旧版 immutable 缓存，规则不变时继续复用已有资源。
static MODULE_PREFIX: LazyLock<String> = LazyLock::new(|| {
    let digest = Sha256::digest(WEB_PATCHES.as_bytes());
    format!(
        "/oc/modules/{:016x}",
        u64::from_be_bytes(digest[..8].try_into().unwrap())
    )
});

pub(super) fn version_modules(html: &str) -> String {
    // 宿主读取 meta 后动态创建 modulepreload。预加载与实际导入必须共用一个 URL，
    // 否则移动端会在同一次启动中把最大的运行时模块下载两次。
    static TAG: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r#"(?i)<(?:script|meta|link)\b[^>]*>"#).unwrap());
    static PRELOAD: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\s(?:name\s*=\s*["']codex-primary-runtime-preload["']|rel\s*=\s*["']modulepreload["'])"#).unwrap()
    });
    static URL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?i)(\s(?:src|href|content)\s*=\s*["'])/assets/"#).unwrap()
    });
    let prefix = format!("${{1}}{}/assets/", *MODULE_PREFIX);
    TAG.replace_all(html, |caps: &regex::Captures| {
        let tag = &caps[0];
        if tag
            .get(..7)
            .is_some_and(|v| v.eq_ignore_ascii_case("<script"))
            || PRELOAD.is_match(tag)
        {
            URL.replace(tag, prefix.as_str()).into_owned()
        } else {
            tag.to_owned()
        }
    })
    .into_owned()
}

// 仅在资源读取阶段去掉当前版本前缀，保留原有的认证、路由和缓存策略。
pub(super) fn module_resource(resource: &str) -> &str {
    resource
        .strip_prefix(MODULE_PREFIX.as_str())
        .filter(|path| path.starts_with("/assets/"))
        .unwrap_or(resource)
}

// 规则随构建产物嵌入。只为发生过替换的脚本生成副本并重新计算缓存标识。
pub(super) fn adapt_web_script(source: &[u8]) -> Option<Vec<u8>> {
    #[derive(serde::Deserialize)]
    struct Patch {
        pattern: String,
        replacement: String,
    }
    static PATCHES: LazyLock<Vec<(Regex, String)>> = LazyLock::new(|| {
        serde_json::from_str::<Vec<Patch>>(WEB_PATCHES)
            .unwrap()
            .into_iter()
            .map(|p| (Regex::new(&p.pattern).unwrap(), p.replacement))
            .collect()
    });
    let mut current: Option<Vec<u8>> = None;
    for (pattern, replacement) in PATCHES.iter() {
        let input = current.as_deref().unwrap_or(source);
        if let std::borrow::Cow::Owned(output) = pattern.replace_all(input, replacement.as_bytes())
        {
            current = Some(output);
        }
    }
    current
}

// 静态引导脚本按内容寻址，动态设置、宿主元数据和会话始终走 no-store。
pub(super) struct Script {
    pub path: String,
    pub source: &'static str,
}
impl Script {
    fn new(name: &str, source: &'static str) -> Self {
        let hash = crate::assets::fingerprint(source.as_bytes());
        Self {
            path: format!("/oc/{name}.{hash}.js"),
            source,
        }
    }
}
pub(super) static BROWSER: LazyLock<Script> =
    LazyLock::new(|| Script::new("browser", include_str!("../../../dist/browser.js")));
pub(super) static STARTUP: LazyLock<Script> =
    LazyLock::new(|| Script::new("start", include_str!("../../../dist/startup.js")));

// 对带有最近会话的首页，仅当所有桌面脚本都是已知的同源模块时才允许延后启动。
// 其他入口、带自定义属性的脚本和旧版宿主都保留原生解析顺序。
fn defer_home_modules(html: &str) -> Option<String> {
    static MODULES: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"(?P<modules>(?:<script type="module" src="/oc/modules/[a-f0-9]{16}/assets/[0-9]+\.[a-f0-9]{10}\.js"></script>\s*)+)</body>"#,
        )
        .unwrap()
    });
    let modules = MODULES.captures(html)?.name("modules")?;
    let prefix = &html[..modules.start()];
    if prefix.to_ascii_lowercase().contains("<script") || prefix.contains("rel=\"modulepreload\"") {
        return None;
    }
    Some(format!(
        r#"{prefix}<template data-oc-home-modules>{}</template>{}"#,
        modules.as_str(),
        &html[modules.end()..]
    ))
}

pub(super) fn application_html(
    html: &str,
    conversation: Option<&str>,
    locale: crate::locale::Locale,
    history: bool,
    preview: Option<&str>,
) -> String {
    static HEAD: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i)<head(?:\s[^>]*)?>").unwrap());
    static BODY: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i)<body(?:\s[^>]*)?>").unwrap());
    let html = version_modules(html);
    let initial = conversation
        .map(|id| format!(r#"<meta name="initial-route" content="/local/{id}">"#))
        .unwrap_or_default();
    let runtime = format!(
        r#"<script src="/oc/bootstrap.js"></script><script src="{}"></script>"#,
        BROWSER.path
    );
    // 没有桌面启动占位的旧页面及测试夹具保留原先的脚本顺序。
    if !html.contains("codex-primary-runtime-preload") || !BODY.is_match(&html) {
        return HEAD
            .replace(&html, format!(r#"$0<base href="/">{initial}{runtime}"#))
            .into_owned();
    }
    let hints = format!(
        r#"$0<base href="/">{initial}<link rel="preload" as="script" href="{}" fetchpriority="high"><link rel="preload" as="script" href="/oc/bootstrap.js"><link rel="preload" as="script" href="{}">"#,
        STARTUP.path, BROWSER.path
    );
    let deferred = (history && conversation.is_none() && preview.is_some())
        .then(|| defer_home_modules(&html))
        .flatten();
    let hints = if deferred.is_some() {
        format!(r#"{hints}<meta name="oc-home-modules">"#)
    } else {
        hints
    };
    let html = HEAD.replace(deferred.as_deref().unwrap_or(&html), hints.as_str());
    // 首屏独立于 React 根节点，切换桌面占位时仍可查看只读内容与重试。
    let (loading, retry, read) = match locale {
        crate::locale::Locale::Chinese => ("正在打开 Codex", "重新加载", "只读历史"),
        crate::locale::Locale::English => ("Opening Codex", "Reload", "Read history"),
    };
    let url = conversation
        .and_then(|id| uuid::Uuid::parse_str(id).ok())
        .map(|id| format!("/oc/history#thread={id}"))
        .unwrap_or_else(|| "/oc/history".into());
    let panel = include_str!("../../../gateway/pages/startup.html")
        .replace("{{LANG}}", locale.tag())
        .replace("{{LOADING}}", loading)
        .replace("{{READ}}", read)
        .replace("{{RETRY}}", retry)
        .replace("{{URL}}", &url)
        .replace("{{HIDDEN}}", if history { "" } else { "hidden" })
        // 会话内容必须最后替换，避免正文中的模板标记被误处理。
        .replace(
            "{{PREVIEW}}",
            if history {
                preview.unwrap_or_default()
            } else {
                ""
            },
        );
    BODY.replace(&html, |m: &regex::Captures| {
        format!(
            r#"{}{panel}<script src="{}"></script>{runtime}"#,
            &m[0], STARTUP.path
        )
    })
    .into_owned()
}

impl Gateway {
    pub(super) async fn bootstrap(&self) -> Result<String> {
        let (metadata, wrappers, initial) = if self.fixture {
            (
                json!({"platform":"fixture"}),
                vec![
                    json!({"source":"function(require,module,exports,process){const e=require('electron');e.contextBridge.exposeInMainWorld('fixture',e.ipcRenderer)}","names":["require","module","exports","process"]}),
                ],
                None,
            )
        } else {
            let live = self
                .attachment
                .live
                .read()
                .await
                .clone()
                .ok_or(Error::message("attachment.errors.hostDisconnected"))?;
            // 仅对声明该同步调用的宿主生效。迁移期间失败时沿用原始同步 IPC。
            let supported = live.wrappers.iter().any(|w| {
                w["source"].as_str().is_some_and(|s| {
                    s.contains("codex_desktop:get-preload-bootstrap-info")
                        && s.contains("desktopSwitch")
                })
            });
            let initial = if supported {
                tokio::time::timeout(
                    std::time::Duration::from_millis(350),
                    live.cdp.eval(
                        "globalThis.__ocRenderer?.bootstrap?.()".into(),
                        live.isolated,
                    ),
                )
                .await
                .ok()
                .and_then(|r| r.ok())
                .filter(|v| v["table"].is_array())
            } else {
                None
            };
            (live.metadata.clone(), live.wrappers.clone(), initial)
        };
        let mut text = format!(
            "globalThis.__ocSettings={};globalThis.__ocProcess={};globalThis.__ocBootInfo={};\nglobalThis.__ocPreload=()=>{{\n",
            self.web_settings().await, metadata, json!(initial)
        );
        for wrapper in wrappers {
            let args = wrapper["names"]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| format!("env[{n}]"))
                .collect::<Vec<_>>()
                .join(",");
            text.push_str(&format!("{{const module={{exports:{{}}}};const env={{module,exports:module.exports,require:globalThis.__ocRequire,process:globalThis.__ocProcess,global:globalThis,setImmediate:(f,...a)=>setTimeout(f,0,...a),clearImmediate:clearTimeout}};({}\n)({args});}}\n",wrapper["source"].as_str().unwrap()));
        }
        text.push_str("};\n");
        Ok(text)
    }
}
