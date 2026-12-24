use crate::{
    App,
    auth::{Principal, SCOPE_CHAT},
    chat::{self, StreamEvent},
    error::ApiError,
};
use axum::{
    Extension,
    extract::{Path, State},
    response::sse::{Event as SseEvent, KeepAlive, Sse},
};
use futures_core::Stream;
use futures_util::stream;
use std::{convert::Infallible, time::Duration};
use tokio::sync::broadcast::error::RecvError;

fn to_sse_event(ev: &StreamEvent) -> SseEvent {
    let name = match ev {
        StreamEvent::Snapshot { .. } => "snapshot",
        StreamEvent::Delta { .. } => "delta",
        StreamEvent::ActivityLinked { .. } => "activity_linked",
        StreamEvent::Done { .. } => "done",
    };
    let data = serde_json::to_string(ev).unwrap_or_else(|_| "{}".to_owned());
    SseEvent::default().event(name).data(data)
}

pub(super) async fn stream_message(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path((session_id, message_id)): Path<(String, String)>,
) -> Result<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>, ApiError> {
    p.require(SCOPE_CHAT)?;
    // Subscribe BEFORE reading the DB snapshot to avoid losing deltas.
    let rx = app.hub.subscribe(&message_id);
    let sid = session_id.clone();
    let mid = message_id.clone();
    let reader = p.clone();
    let snapshot = app
        .query_raw(move |db| {
            reader.require_live(db, SCOPE_CHAT)?;
            chat::get_message(db, &sid, &mid)
        })
        .await?;
    let snapshot_version = snapshot.version;
    let is_terminal = snapshot.status != "streaming";

    let mut events = vec![Ok::<SseEvent, Infallible>(to_sse_event(
        &StreamEvent::Snapshot {
            message: snapshot.clone(),
        },
    ))];
    let rx_for_live = if is_terminal {
        events.push(Ok(to_sse_event(&StreamEvent::Done { message: snapshot })));
        None
    } else {
        rx
    };

    let live = stream::unfold(
        (
            rx_for_live,
            snapshot_version,
            app,
            session_id,
            message_id,
            p,
        ),
        |(rx, mut version, app, sid, mid, principal)| async move {
            let mut rx = rx?;
            loop {
                let ev = match rx.recv().await {
                    Ok(StreamEvent::Delta { version: v, .. }) if v <= version => continue,
                    Ok(ev @ StreamEvent::Delta { version: v, .. }) if v == version + 1 => {
                        version = v;
                        ev
                    }
                    Ok(ev @ (StreamEvent::ActivityLinked { .. } | StreamEvent::Done { .. })) => ev,
                    // Refresh after a broadcast gap, version jump or lost terminal event.
                    // Keep the receiver subscribed while reading to avoid a second gap.
                    other => {
                        let closed = matches!(other, Err(RecvError::Closed));
                        let (s, m, p) = (sid.clone(), mid.clone(), principal.clone());
                        let message = app
                            .query_raw(move |db| {
                                p.require_live(db, SCOPE_CHAT)?;
                                chat::get_message(db, &s, &m)
                            })
                            .await
                            .ok()?;
                        version = message.version;
                        if message.status != "streaming" {
                            StreamEvent::Done { message }
                        } else if closed {
                            return None;
                        } else {
                            StreamEvent::Snapshot { message }
                        }
                    }
                };
                if let Principal::Client { .. } = &principal {
                    let reader = principal.clone();
                    app.query_raw(move |db| reader.require_live(db, SCOPE_CHAT))
                        .await
                        .ok()?;
                }
                let next = (!matches!(ev, StreamEvent::Done { .. })).then_some(rx);
                return Some((
                    Ok(to_sse_event(&ev)),
                    (next, version, app, sid, mid, principal),
                ));
            }
        },
    );

    use futures_util::StreamExt as _;
    let combined = stream::iter(events).chain(live);
    Ok(Sse::new(combined).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}
