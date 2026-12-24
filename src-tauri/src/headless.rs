//! 命令行启动入口，与桌面入口共用配置及网关实现。
use crate::{
    config::{self, Store},
    enhancements::token_usage::Prices,
    gateway,
    locale::Locale,
    network::{access_url, lan_addresses},
    root,
};
pub fn run() {
    #[cfg(windows)]
    unsafe {
        // GUI 入口不创建控制台；命令行模式复用调用者的控制台以支持输出和 Ctrl+C。
        use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let system = Locale::system();
        let store = Store::load(root()).unwrap_or_else(|error| {
            panic!(
                "{}: {}",
                system.text("launcher.startup.configReadFailed"),
                error.localized(system)
            )
        });
        let locale = store.config.language.resolve();
        let args: Vec<_> = std::env::args().collect();
        let id = args
            .windows(2)
            .find(|pair| pair[0] == "--instance")
            .map(|pair| pair[1].as_str())
            .filter(|id| *id != "daily") // 兼容旧命令行脚本。
            .unwrap_or(config::DEFAULT_INSTANCE_ID);
        let instance = store
            .instance(id)
            .unwrap_or_else(|error| panic!("{}", error.localized(locale)));
        let addresses = instance.lan.then(lan_addresses).unwrap_or_default();
        let url = access_url(
            &addresses,
            instance.lan_address.as_deref(),
            instance.web_port,
        );
        let fixture = cfg!(debug_assertions) && args.iter().any(|a| a == "--fixture");
        // 仅显式启用的独立窗口允许命令行模式代为启动，保留当前桌面进程。
        #[cfg(target_os = "macos")]
        if !fixture
            && instance.remote_profile().is_some()
            && crate::process::find(&instance).is_ok_and(|p| p.is_none())
        {
            crate::process::launch(&instance).unwrap_or_else(|e| panic!("{}", e.localized(locale)));
        }
        let prices = Prices::new(
            store.root.clone(),
            store.config.settings["enhancements"]["tokenUsage"] == true,
        );
        let pricing = (!fixture).then(|| tokio::spawn(prices.clone().run()));
        let running = gateway::Gateway::start(
            store.root.clone(),
            store.config.clone(),
            instance,
            fixture,
            prices,
        )
        .await
        .unwrap_or_else(|error| {
            panic!(
                "{}: {}",
                locale.text("gateway.startup.failed"),
                error.localized(locale)
            )
        });
        println!("OpenCodex Rust {url}");
        if let Some(password) = store.initial_password {
            println!("Initial access password: {password}");
        }
        // 服务管理器默认发送 SIGTERM，和控制台退出一样释放隧道和所有预览。
        #[cfg(unix)]
        {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
            tokio::select! {
                _ = tokio::signal::ctrl_c()=>{},
                _ = term.recv()=>{}
            }
        }
        #[cfg(not(unix))]
        if tokio::signal::ctrl_c().await.is_err() {
            std::future::pending::<()>().await;
        }
        running.stop().await;
        if let Some(pricing) = pricing {
            pricing.abort();
        }
    });
}
