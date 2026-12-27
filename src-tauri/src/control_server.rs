use axum::{
    body::{to_bytes, Body},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        FromRequestParts, State,
    },
    http::{Request, StatusCode},
    response::Response,
    Router,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::sync::{broadcast, oneshot, watch, Semaphore};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    listening: bool,
    allow_lan: bool,
    host: Option<String>,
    port: Option<u16>,
    error: Option<serde_json::Value>,
}
impl Default for Status {
    fn default() -> Self {
        Self {
            listening: false,
            allow_lan: false,
            host: None,
            port: None,
            error: None,
        }
    }
}
struct Running {
    events: Option<broadcast::Sender<String>>,
    // 服务关闭和密钥轮换时，及时终止已升级的连接。
    _lifetime: watch::Sender<()>,
    status: Status,
    stop: oneshot::Sender<()>,
    task: tauri::async_runtime::JoinHandle<()>,
}
#[derive(Default)]
pub struct ControlState {
    servers: Mutex<HashMap<String, Running>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    sequence: AtomicU64,
}
// 客户端断开导致请求任务取消时，也必须释放等待回传的条目。
struct PendingRequest {
    shared: Arc<ControlState>,
    id: u64,
}
impl Drop for PendingRequest {
    fn drop(&mut self) {
        self.shared.pending.lock().unwrap().remove(&self.id);
    }
}
#[derive(Deserialize)]
pub struct Reply {
    status: u16,
    body: String,
    content_type: String,
}
#[derive(Clone, Serialize)]
pub struct BridgeRequest {
    id: u64,
    kind: String,
    method: String,
    path: String,
    body: String,
    accept: String,
    protocol: Option<String>,
}
#[derive(Clone)]
struct Endpoint {
    publish: Arc<dyn Fn(BridgeRequest) -> bool + Send + Sync>,
    events: Option<broadcast::Sender<String>>,
    lifetime: watch::Receiver<()>,
    sockets: Arc<Semaphore>,
    shared: Arc<ControlState>,
    kind: String,
    key: String,
    host: String,
    port: u16,
    permits: Arc<Semaphore>,
}

fn response(status: u16, message: &str) -> Response {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Body::from(message.to_owned()))
        .unwrap()
}
fn key_matches(expected: &str, actual: &str) -> bool {
    expected.len() == actual.len()
        && expected
            .bytes()
            .zip(actual.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

async fn handle(State(endpoint): State<Endpoint>, request: Request<Body>) -> Response {
    let Ok(_permit) = endpoint.permits.try_acquire() else {
        return response(429, "{\"error\":\"too many requests\"}");
    };
    let headers = request.headers();
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let allowed_hosts = [
        format!("127.0.0.1:{}", endpoint.port),
        format!("localhost:{}", endpoint.port),
        format!("{}:{}", endpoint.host, endpoint.port),
    ];
    if headers.contains_key("origin") || !allowed_hosts.iter().any(|value| value == host) {
        return response(403, "{\"error\":\"origin or host denied\"}");
    }
    let key_header = if endpoint.kind == "mcp" {
        "x-mcp-key"
    } else {
        "x-api-key"
    };
    if !key_matches(
        &endpoint.key,
        headers
            .get(key_header)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
    ) {
        return response(401, "{\"error\":\"invalid access key\"}");
    }
    if request.uri().path() == "/ws" {
        let Some(events) = endpoint.events.clone() else {
            return response(404, r#"{"error":"websocket disabled"}"#);
        };
        let Ok(permit) = endpoint.sockets.clone().try_acquire_owned() else {
            return response(429, r#"{"error":"too many WebSocket clients"}"#);
        };
        let (mut parts, _) = request.into_parts();
        let Ok(upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &()).await else {
            return response(400, r#"{"error":"invalid upgrade"}"#);
        };
        drop(_permit);
        return upgrade
            .max_frame_size(8192)
            .max_message_size(8192)
            .on_upgrade(move |socket| async move {
                let _permit = permit;
                serve_socket(socket, endpoint, events).await;
            });
    }
    let method = request.method().as_str().to_owned();
    let path = request.uri().path().to_owned();
    if endpoint.kind == "mcp" && (method != "POST" || path != "/mcp") {
        return response(405, "{\"error\":\"use POST /mcp\"}");
    }
    let accept = headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json, text/event-stream")
        .to_owned();
    let protocol = headers
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let bytes =
        match tokio::time::timeout(Duration::from_secs(3), to_bytes(request.into_body(), 65536))
            .await
        {
            Ok(Ok(bytes)) => bytes,
            _ => return response(413, "{\"error\":\"body too large or incomplete\"}"),
        };
    let Ok(body) = String::from_utf8(bytes.to_vec()) else {
        return response(400, "{\"error\":\"invalid UTF-8\"}");
    };
    let Some(reply) = forward(
        &endpoint,
        BridgeRequest {
            id: 0,
            kind: endpoint.kind.clone(),
            method,
            path,
            body,
            accept,
            protocol,
        },
    )
    .await
    else {
        return response(503, r#"{"error":"keep SPlayer in foreground"}"#);
    };
    Response::builder()
        .status(StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .header(
            "content-type",
            if reply.content_type == "text/event-stream" {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .header("cache-control", "no-store")
        .body(Body::from(reply.body))
        .unwrap()
}

/// HTTP 和 WebSocket 共用同一条有超时和取消清理的控制通路。
async fn forward(endpoint: &Endpoint, mut event: BridgeRequest) -> Option<Reply> {
    let id = endpoint.shared.sequence.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    endpoint.shared.pending.lock().unwrap().insert(id, tx);
    let _pending = PendingRequest {
        shared: endpoint.shared.clone(),
        id,
    };
    event.id = id;
    if !(endpoint.publish)(event) {
        return None;
    }
    let reply = tokio::time::timeout(Duration::from_secs(15), rx)
        .await
        .ok()?
        .ok()?;
    (reply.body.len() <= 1024 * 1024).then_some(reply)
}

/// 只在存在订阅者时通知前端推流，避免播放中持续跨进程轮询。
fn report_clients(endpoint: &Endpoint, count: usize) {
    (endpoint.publish)(BridgeRequest {
        id: 0,
        kind: "wsClients".into(),
        method: String::new(),
        path: String::new(),
        body: count.to_string(),
        accept: String::new(),
        protocol: None,
    });
}

async fn send_text(socket: &mut WebSocket, text: String) -> bool {
    matches!(
        tokio::time::timeout(
            Duration::from_secs(3),
            socket.send(Message::Text(text.into()))
        )
        .await,
        Ok(Ok(()))
    )
}

/// 连接数、消息长度和推送队列均有上限，慢客户端不会阻塞播放。
async fn serve_socket(
    mut socket: WebSocket,
    endpoint: Endpoint,
    events: broadcast::Sender<String>,
) {
    let mut lifetime = endpoint.lifetime.clone();
    if lifetime.has_changed().is_err() {
        return;
    }
    let mut rx = events.subscribe();
    let clients = events.receiver_count();
    report_clients(&endpoint, clients);
    let session = async {
        let hello = serde_json::json!({"kind":"hello","clients":clients}).to_string();
        if !send_text(&mut socket, hello).await {
            return;
        }
        loop {
            let reply = tokio::select! {
                packet = rx.recv() => match packet {
                    Ok(event) => event,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                },
                incoming = socket.recv() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let request = BridgeRequest {
                            id: 0, kind: "ws".into(), method: "WS".into(), path: "/ws".into(),
                            body: text.to_string(), accept: String::new(), protocol: None,
                        };
                        forward(&endpoint, request).await.map(|reply| reply.body)
                            .unwrap_or_else(|| r#"{"kind":"error","op":"?","error":"player unavailable"}"#.into())
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Binary(_))) => r#"{"kind":"error","op":"?","error":"JSON text required"}"#.into(),
                    _ => break,
                },
            };
            if !send_text(&mut socket, reply).await {
                break;
            }
        }
    };
    tokio::select! { _ = lifetime.changed() => (), _ = session => () }
    drop(rx);
    if lifetime.has_changed().is_ok() {
        report_clients(&endpoint, events.receiver_count());
    }
}

#[tauri::command]
pub fn control_broadcast(state: tauri::State<'_, Arc<ControlState>>, event: String) {
    if event.len() > 1024 * 1024 {
        return;
    }
    if let Some(events) = state
        .servers
        .lock()
        .unwrap()
        .get("external")
        .and_then(|server| server.events.as_ref())
    {
        let _ = events.send(event);
    }
}

#[tauri::command]
pub fn control_reply(state: tauri::State<'_, Arc<ControlState>>, id: u64, reply: Reply) {
    if let Some(sender) = state.pending.lock().unwrap().remove(&id) {
        let _ = sender.send(reply);
    }
}
#[tauri::command]
pub fn control_status(state: tauri::State<'_, Arc<ControlState>>, kind: String) -> Status {
    state
        .servers
        .lock()
        .unwrap()
        .get(&kind)
        .map(|server| server.status.clone())
        .unwrap_or_default()
}
#[tauri::command]
pub async fn control_stop(
    state: tauri::State<'_, Arc<ControlState>>,
    kind: String,
) -> Result<(), String> {
    let previous = state.servers.lock().unwrap().remove(&kind);
    if let Some(server) = previous {
        drop(server._lifetime);
        let _ = server.stop.send(());
        let _ = server.task.await;
    }
    Ok(())
}

#[tauri::command]
pub async fn control_start(
    app: AppHandle,
    state: tauri::State<'_, Arc<ControlState>>,
    kind: String,
    port: u16,
    allow_lan: bool,
    ws_enabled: Option<bool>,
    key: String,
) -> Result<Status, String> {
    if !["mcp", "external"].contains(&kind.as_str())
        || port < 1024
        || key.len() < 32
        || key.len() > 128
    {
        return Err("控制服务配置无效".into());
    }
    let previous = state.servers.lock().unwrap().remove(&kind);
    if let Some(server) = previous {
        drop(server._lifetime);
        let _ = server.stop.send(());
        let _ = server.task.await;
    }
    let bind = if allow_lan { "0.0.0.0" } else { "127.0.0.1" };
    let listener = tokio::net::TcpListener::bind((bind, port))
        .await
        .map_err(|e| e.to_string())?;
    let host = if allow_lan {
        let socket = std::net::UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
        socket.connect("192.0.2.1:9").map_err(|e| e.to_string())?;
        socket
            .local_addr()
            .map_err(|e| e.to_string())?
            .ip()
            .to_string()
    } else {
        "127.0.0.1".into()
    };
    let status = Status {
        listening: true,
        allow_lan,
        host: Some(host.clone()),
        port: Some(port),
        error: None,
    };
    let events = (kind == "external" && ws_enabled == Some(true)).then(|| broadcast::channel(16).0);
    let (lifetime, closed) = watch::channel(());
    let endpoint = Endpoint {
        publish: Arc::new(move |event| {
            app.emit_to("main", "mobile-control-request", event).is_ok()
        }),
        events: events.clone(),
        lifetime: closed,
        sockets: Arc::new(Semaphore::new(8)),
        shared: state.inner().clone(),
        kind: kind.clone(),
        key,
        host,
        port,
        permits: Arc::new(Semaphore::new(8)),
    };
    let (stop, stopped) = oneshot::channel();
    let router = Router::new().fallback(handle).with_state(endpoint);
    let task = tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await;
    });
    state.servers.lock().unwrap().insert(
        kind,
        Running {
            events,
            _lifetime: lifetime,
            status: status.clone(),
            stop,
            task,
        },
    );
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keys_require_exact_match() {
        assert!(key_matches("secret", "secret"));
        assert!(!key_matches("secret", "secreT"));
        assert!(!key_matches("secret", ""));
    }
}

#[cfg(test)]
#[path = "control_socket_tests.rs"]
mod socket_tests;
