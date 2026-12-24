//! 反向转发只连接本机已鉴权的网关。由系统 OpenSSH 负责密钥和服务器身份验证。
use crate::config::Instance;
use std::{
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{process::Command, sync::watch};

fn command(instance: &Instance) -> Command {
    let access = &instance.private_access;
    let mut ssh = Command::new("ssh");
    // 不复用个人终端的主连接，停止实例时只关闭自己持有的隧道。
    ssh.args([
        "-NT",
        "-S",
        "none",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oConnectTimeout=12",
        "-oConnectionAttempts=1",
        "-oExitOnForwardFailure=yes",
        "-oForwardAgent=no",
        "-oForwardX11=no",
        "-oPermitLocalCommand=no",
        "-oServerAliveInterval=15",
        "-oServerAliveCountMax=3",
        "-oForkAfterAuthentication=no",
    ]);
    for port in std::iter::once(instance.web_port).chain(access.previews.iter().map(|p| p.listen)) {
        ssh.arg("-R")
            .arg(format!("127.0.0.1:{port}:127.0.0.1:{port}"));
    }
    ssh.arg("--")
        .arg(&access.ssh_host)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    ssh
}

pub(super) async fn run(instance: Instance, mut stop: watch::Receiver<bool>) {
    let mut delay = 1;
    while !*stop.borrow() {
        let started = Instant::now();
        if let Ok(mut child) = command(&instance).spawn() {
            tokio::select! {
                _ = stop.changed() => {
                    let _ = child.kill().await;
                    return;
                }
                _ = child.wait() => {}
            }
        }
        // 网络变化后尽快恢复，持续失败则退避，最多每半分钟重试一次。
        if started.elapsed() >= Duration::from_secs(60) {
            delay = 1;
        }
        eprintln!("OpenCodex: SSH disconnected, reconnecting in {delay}s");
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
        }
        delay = (delay * 2).min(30);
    }
}
