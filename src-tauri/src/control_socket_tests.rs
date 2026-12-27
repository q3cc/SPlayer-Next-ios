use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as Frame},
};

/// 在本机临时端口验证真实握手、双向消息、密钥限制和服务关闭。
#[tokio::test]
async fn authenticated_session_lifecycle() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (lifetime, closed) = watch::channel(());
    let events = broadcast::channel(8).0;
    let shared = Arc::new(ControlState::default());
    let state = shared.clone();
    let key = "1".repeat(64);
    let endpoint = Endpoint {
        host: "127.0.0.1".into(),
        port: addr.port(),
        kind: "external".into(),
        key: key.clone(),
        permits: Arc::new(Semaphore::new(2)),
        sockets: Arc::new(Semaphore::new(2)),
        lifetime: closed,
        events: Some(events.clone()),
        shared,
        publish: Arc::new(move |event| {
            if event.kind == "ws" {
                assert_eq!(event.body, r#"{"op":"pause"}"#);
                let tx = state.pending.lock().unwrap().remove(&event.id).unwrap();
                let _ = tx.send(Reply {
                    status: 200,
                    content_type: "application/json".into(),
                    body: r#"{"kind":"ack","op":"pause"}"#.into(),
                });
            }
            true
        }),
    };
    let router = Router::new().fallback(handle).with_state(endpoint);
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let url = format!("ws://{addr}/ws");
    assert!(connect_async(&url).await.is_err());
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert("x-api-key", key.parse().unwrap());
    let mut web = request.clone();
    web.headers_mut()
        .insert("origin", "https://example.org".parse().unwrap());
    assert!(connect_async(web).await.is_err());
    let (mut socket, _) = connect_async(request).await.unwrap();
    let hello = socket.next().await.unwrap().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(hello.to_text().unwrap()).unwrap()["clients"],
        1
    );
    socket.send(Frame::text(r#"{"op":"pause"}"#)).await.unwrap();
    assert_eq!(
        socket.next().await.unwrap().unwrap().to_text().unwrap(),
        r#"{"kind":"ack","op":"pause"}"#
    );
    events.send("status".into()).unwrap();
    assert_eq!(
        socket.next().await.unwrap().unwrap().to_text().unwrap(),
        "status"
    );
    drop(lifetime);
    assert!(!matches!(
        tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .unwrap(),
        Some(Ok(Frame::Text(_)))
    ));
    task.abort();
}
use serde_json::Value;
