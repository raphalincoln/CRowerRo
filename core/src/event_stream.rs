use crate::{App, ObservationStream};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
};
use futures_util::stream;
use serde::Deserialize;
use std::{collections::VecDeque, convert::Infallible, sync::Arc, time::Duration};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    profile_id: Option<String>,
    after: Option<u64>,
}

pub async fn events(
    State(app): State<Arc<App>>,
    Query(query): Query<Subscription>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let id = query.profile_id.as_deref();
    if id.is_some_and(|id| app.profiles.read(id).is_err()) {
        return Err(StatusCode::NOT_FOUND);
    }
    let observation = app
        .observation(id)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let cursor = match headers.get("last-event-id") {
        Some(value) => Some(
            value
                .to_str()
                .ok()
                .and_then(|value| value.parse().ok())
                .ok_or(StatusCode::BAD_REQUEST)?,
        ),
        None => query.after,
    };
    Ok(open(observation, cursor).await)
}

async fn open(observation: ObservationStream, cursor: Option<u64>) -> Response {
    let updates = observation.lock().await.subscribe();
    let after = cursor.unwrap_or(*updates.borrow());
    let pending: VecDeque<Event> = VecDeque::new();
    let events = stream::unfold(
        (observation, updates, after, pending),
        |(observation, mut updates, mut after, mut pending)| async move {
            loop {
                if let Some(event) = pending.pop_front() {
                    return Some((
                        Ok::<_, Infallible>(event),
                        (observation, updates, after, pending),
                    ));
                }
                updates.borrow_and_update();
                {
                    let current = observation.lock().await;
                    for event in current.events_after(after) {
                        let seq = event["seq"].as_u64().expect("event sequence");
                        pending.push_back(
                            Event::default().id(seq.to_string()).data(event.to_string()),
                        );
                        after = seq;
                    }
                }
                if pending.is_empty() && updates.changed().await.is_err() {
                    return None;
                }
            }
        },
    );
    Sse::new(events)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
        .into_response()
}

pub async fn sample(app: Arc<App>) {
    loop {
        // Only attached profiles need background reads. HTTP snapshots and polls
        // still work independently when there are no EventSource clients.
        let streams: Vec<_> = app
            .observations
            .lock()
            .expect("observation registry")
            .iter()
            .filter(|(_, observation)| {
                observation
                    .try_lock()
                    .is_ok_and(|current| current.has_subscribers())
            })
            .map(|(id, observation)| (id.clone(), observation.clone()))
            .collect();
        let mut reads = tokio::task::JoinSet::new();
        for (id, observation) in streams {
            let app = app.clone();
            reads.spawn(async move {
                let mut observation = observation.lock().await;
                if observation.has_subscribers() {
                    let _ = app
                        .refresh_observation(id.as_deref(), &mut observation)
                        .await;
                }
            });
        }
        while reads.join_next().await.is_some() {}
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, body::Body, http::Request, routing::get};
    use hyper::{body::Body as _, client::conn::http1};
    use hyper_util::rt::TokioIo;
    use serde_json::{Value, json};
    use std::{future::poll_fn, path::PathBuf, pin::Pin, time::Instant};
    use tokio::{
        net::{TcpListener, TcpStream},
        task::JoinHandle,
        time::timeout,
    };

    async fn listen(app: Arc<App>) -> (std::net::SocketAddr, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // The test listener accepts SSE only, so no command can trigger an update.
        let router = Router::new()
            .route("/core/events", get(events))
            .with_state(app);
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (addr, task)
    }

    async fn connect(
        addr: std::net::SocketAddr,
        uri: &str,
        last_id: Option<u64>,
    ) -> hyper::body::Incoming {
        let socket = TcpStream::connect(addr).await.unwrap();
        let (mut sender, connection) = http1::handshake(TokioIo::new(socket)).await.unwrap();
        tokio::spawn(connection);
        let mut request = Request::builder().uri(uri).header("host", addr.to_string());
        if let Some(last_id) = last_id {
            request = request.header("last-event-id", last_id.to_string());
        }
        let response = sender
            .send_request(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "text/event-stream");
        response.into_body()
    }

    async fn next_event(body: &mut hyper::body::Incoming) -> (u64, Value) {
        timeout(Duration::from_secs(5), async {
            let mut bytes = Vec::new();
            loop {
                let frame = poll_fn(|cx| Pin::new(&mut *body).poll_frame(cx))
                    .await
                    .unwrap()
                    .unwrap();
                if let Ok(data) = frame.into_data() {
                    bytes.extend_from_slice(&data);
                    let text = std::str::from_utf8(&bytes).unwrap();
                    if let Some((record, _)) = text.split_once("\n\n") {
                        let id = record
                            .lines()
                            .find_map(|line| line.strip_prefix("id: "))
                            .unwrap()
                            .parse()
                            .unwrap();
                        let data = record
                            .lines()
                            .find_map(|line| line.strip_prefix("data: "))
                            .unwrap();
                        return (id, serde_json::from_str(data).unwrap());
                    }
                }
            }
        })
        .await
        .expect("evento SSE não recebido")
    }

    #[tokio::test]
    async fn reconnect_uses_last_event_id_and_pushes_later_changes() {
        let app = crate::test_app(crate::Lab::new(PathBuf::new()));
        let stream = app.observation(None).unwrap();
        let seq = {
            let mut observation = stream.lock().await;
            observation.observe(&Ok(json!({"hp": 40})), 1);
            let seq = observation.snapshot()["seq"].as_u64().unwrap();
            observation.observe(&Ok(json!({"hp": 35})), 2);
            seq
        };
        let (addr, server) = listen(app).await;
        let mut body = connect(addr, "/core/events?after=0", Some(seq)).await;
        let (id, replay) = next_event(&mut body).await;
        assert_eq!(id, seq + 1);
        assert_eq!(
            replay,
            json!({"v":1,"kind":"event","seq":id,"ts":2,
            "type":"character:status","data":{"hp":35,"ts":2}})
        );
        let started = Instant::now();
        stream.lock().await.observe(&Ok(json!({"hp": 30})), 3);
        let (id, pushed) = next_event(&mut body).await;
        assert_eq!(id, seq + 2);
        assert_eq!(pushed["data"]["hp"], 30);
        println!(
            "Alteração publicada até o evento SSE: {} ms, zero POSTs",
            started.elapsed().as_millis()
        );
        server.abort();
    }

    #[tokio::test]
    #[ignore = "precisa do MariaDB e do perfil de leitura do laboratório"]
    async fn sampler_pushes_lab_state_without_any_command() {
        let lab = std::env::var_os("CROWERRO_LAB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../work/rathena-lab")
            });
        let app = crate::test_app(crate::Lab::new(lab.join("crowerro-readonly.cnf")));
        let (addr, server) = listen(app.clone()).await;
        let mut body = connect(addr, "/core/events", None).await;
        let started = Instant::now();
        let sampler = tokio::spawn(sample(app));
        for expected in ["system:state", "agent:status_update", "character:status"] {
            let (id, event) = next_event(&mut body).await;
            assert_eq!(event["v"], 1);
            assert_eq!(event["seq"], id);
            assert_eq!(event["type"], expected);
        }
        println!(
            "Três eventos do MariaDB em {} ms, zero POSTs",
            started.elapsed().as_millis()
        );
        sampler.abort();
        server.abort();
    }
}
