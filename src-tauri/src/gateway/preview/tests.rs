//! 通过真实回环套接字验证授权、请求头、升级与撤销，避免只验证解析器。
use super::*;
use crate::{
    config::{Store, DEFAULT_INSTANCE_ID},
    enhancements::token_usage::Prices,
};
use axum::{extract::ws::WebSocketUpgrade, http::HeaderMap, routing::get};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

async fn echo(headers: HeaderMap) -> Response {
    for key in [
        "cookie",
        "authorization",
        "forwarded",
        "x-forwarded-for",
        "x-real-ip",
        "referer",
        "x-test-hop",
    ] {
        assert!(!headers.contains_key(key), "{key}");
    }
    assert_eq!(headers["range"], "bytes=0-1");
    Response::builder()
        .status(206)
        .header("set-cookie", "private=1")
        .header("content-range", "bytes 0-1/50")
        .body(Body::from("ok"))
        .unwrap()
}
async fn upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut s| async move {
        while let Some(Ok(msg)) = s.recv().await {
            if s.send(msg).await.is_err() {
                break;
            }
        }
    })
}
#[tokio::test]
async fn private_proxy_round_trip() {
    let root = std::env::temp_dir().join(format!("oc-preview-{}", token()));
    let mut store = Store::load(root.clone()).unwrap();
    let backend = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let web = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let listen = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let target = backend.local_addr().unwrap().port();
    let port = listen.local_addr().unwrap().port();
    let web_port = web.local_addr().unwrap().port();
    let api = format!("http://127.0.0.1:{web_port}");
    let preview = format!("http://127.0.0.1:{port}");
    let host = format!("localhost:{port}");
    let router = Router::new()
        .route("/file", get(echo))
        .route("/socket", get(upgrade))
        .route(
            "/redirect",
            get(move || async move {
                Response::builder()
                    .status(302)
                    .header("Location", format!("http://127.0.0.1:{target}/file?q=2"))
                    .body(Body::empty())
                    .unwrap()
            }),
        );
    let backend = tokio::spawn(axum::serve(backend, router).into_future());
    drop((listen, web));
    store.config.instances[0].web_port = web_port;
    store.config.instances[0].private_access.previews = vec![Preview {
        target,
        listen: port,
        domain: String::new(),
    }];
    let running = Gateway::start(
        root.clone(),
        store.config.clone(),
        store.instance(DEFAULT_INSTANCE_ID).unwrap(),
        true,
        Prices::new(root.clone(), false),
    )
    .await
    .unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let login = client
        .post(format!("{api}/oc/login"))
        .header("origin", &api)
        .json(&json!({"password":store.initial_password}))
        .send()
        .await
        .unwrap();
    let credential = login.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    // 快速入口必须先认证，不能在 URL 里选择任意服务或生成授权。
    let listing = format!("{api}/oc/previews?port=80");
    let anonymous = client
        .get(&listing)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(anonymous.contains("id=\"login\""));
    assert!(!anonymous.contains(&format!("localhost:{target}")));
    let signed_in = client
        .get(&listing)
        .header("cookie", credential)
        .send()
        .await
        .unwrap();
    assert_eq!(signed_in.status(), 200);
    assert_eq!(signed_in.headers()["cache-control"], "no-store");
    let html = signed_in.text().await.unwrap();
    assert!(html.contains(&format!("localhost:{target}")));
    assert!(!html.contains("localhost:80<"));
    assert!(!html.contains("name=\"ticket\""));
    assert!(!html.contains("bootstrap.js"));
    let request = |data: String| {
        client
            .post(format!("{api}/oc/preview"))
            .header("origin", &api)
            .header("cookie", credential)
            .body(data)
    };
    for data in [
        "port=80&path=/".to_owned(),
        format!("port={target}&path=//elsewhere.test"),
        format!("port={target}&path=/%5Cfoo"),
    ] {
        assert_eq!(request(data).send().await.unwrap().status(), 403);
    }
    let page = request(format!("port={target}&path=/file%3Fq%3D2%23a"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let key = page
        .split("name=\"ticket\" value=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    let redeem = || {
        client
            .post(format!("{preview}{OPEN}"))
            .header("host", &host)
            .header("origin", &api)
            .body(format!("ticket={key}"))
    };
    let res = redeem().send().await.unwrap();
    assert_eq!(res.status(), 303);
    assert_eq!(res.headers()["location"], "/file?q=2#a");
    let cookie = res.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    assert_eq!(redeem().send().await.unwrap().status(), 403);
    let load = |path: &str| client.get(format!("{preview}{path}")).header("host", &host);
    assert_eq!(load("/file").send().await.unwrap().status(), 403);
    let served = load("/file")
        .header("cookie", cookie)
        .header("range", "bytes=0-1")
        .header("authorization", "test")
        .header("forwarded", "test")
        .header("x-forwarded-for", "test")
        .header("connection", "x-test-hop")
        .header("x-test-hop", "1")
        .send()
        .await
        .unwrap();
    assert_eq!(served.status(), 206);
    assert!(!served.headers().contains_key("set-cookie"));
    assert_eq!(served.text().await.unwrap(), "ok");
    let redirect = load("/redirect")
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(
        redirect.headers()["location"],
        format!("http://{host}/file?q=2")
    );
    let mut ws = format!("ws://127.0.0.1:{port}/socket")
        .into_client_request()
        .unwrap();
    ws.headers_mut().insert("host", host.parse().unwrap());
    ws.headers_mut()
        .insert("origin", format!("http://{host}").parse().unwrap());
    ws.headers_mut().insert("cookie", cookie.parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(ws).await.unwrap();
    socket.send(Message::Text("hmr".into())).await.unwrap();
    assert_eq!(
        socket.next().await.unwrap().unwrap().into_text().unwrap(),
        "hmr"
    );
    assert_eq!(
        client
            .post(format!("{api}/oc/logout"))
            .header("origin", &api)
            .header("cookie", credential)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        load("/file")
            .header("cookie", cookie)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let closed = tokio::time::timeout(std::time::Duration::from_secs(3), socket.next())
        .await
        .unwrap();
    assert!(!matches!(closed, Some(Ok(Message::Text(_)))));
    running.stop().await;
    backend.abort();
    tokio::fs::remove_dir_all(root).await.unwrap();
}
