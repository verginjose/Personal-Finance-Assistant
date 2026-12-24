use pfa_command::notifications::changes::ChangeEvent;
use pfa_command::notifications::events::{
    ControlEnvelope, Events, LIVE_CONTROL_CHANNEL, LIVE_EVENTS_CHANNEL, PubSubEnvelope, StreamFrame,
};
use uuid::Uuid;

#[tokio::test]
async fn cross_pod_pubsub_delivers_once_and_revokes_targeted_sessions() {
    let pod_a = Events::new();
    let pod_b = Events::new();

    let user = Uuid::new_v4();
    let sid_desktop = Uuid::new_v4();
    let sid_mobile = Uuid::new_v4();

    let (_conn_a, mut rx_a) = pod_a.subscribe(user, Some(sid_desktop)).await;
    let (_conn_b, mut rx_b) = pod_b.subscribe(user, Some(sid_mobile)).await;

    // Simulate Redis Pub/Sub fanning out a committed change event to both pods.
    let change = ChangeEvent {
        schema_version: 1,
        event_id: "evt-42".into(),
        cursor: "v1:42".into(),
        entity: "group-expense".into(),
        operation: "update".into(),
        entity_id: "456".into(),
        group_id: Some(7),
        revision: Some(8),
        mutation_id: Some("op-1".into()),
    };
    let encoded_change = serde_json::to_string(&change).unwrap();
    let env = PubSubEnvelope {
        kind: "change".into(),
        user_id: user,
        payload: encoded_change.clone(),
    };
    let wire = serde_json::to_string(&env).unwrap();

    pod_a.apply_pubsub_message(LIVE_EVENTS_CHANNEL, &wire).await;
    pod_b.apply_pubsub_message(LIVE_EVENTS_CHANNEL, &wire).await;

    assert_eq!(
        rx_a.try_recv().unwrap(),
        StreamFrame::Change(encoded_change.clone())
    );
    assert_eq!(
        rx_b.try_recv().unwrap(),
        StreamFrame::Change(encoded_change)
    );
    assert!(rx_a.try_recv().is_err(), "pod A must receive once");
    assert!(rx_b.try_recv().is_err(), "pod B must receive once");

    // Revoking only desktop session closes pod A's stream while pod B's mobile stream stays open.
    let revoke_one = serde_json::to_string(&ControlEnvelope {
        kind: "session-revoked".into(),
        user_id: user,
        sid: Some(sid_desktop),
        all_sessions: false,
    })
    .unwrap();
    pod_a
        .apply_pubsub_message(LIVE_CONTROL_CHANNEL, &revoke_one)
        .await;
    pod_b
        .apply_pubsub_message(LIVE_CONTROL_CHANNEL, &revoke_one)
        .await;

    assert_eq!(rx_a.try_recv().unwrap(), StreamFrame::Close);
    assert!(
        rx_b.try_recv().is_err(),
        "mobile session on pod B must survive single-session logout"
    );

    // Password change revokes all sessions across pods.
    let revoke_all = serde_json::to_string(&ControlEnvelope {
        kind: "session-revoked".into(),
        user_id: user,
        sid: None,
        all_sessions: true,
    })
    .unwrap();
    pod_a
        .apply_pubsub_message(LIVE_CONTROL_CHANNEL, &revoke_all)
        .await;
    pod_b
        .apply_pubsub_message(LIVE_CONTROL_CHANNEL, &revoke_all)
        .await;

    assert_eq!(rx_b.try_recv().unwrap(), StreamFrame::Close);
}

#[tokio::test]
async fn slow_consumer_queue_is_bounded_and_pubsub_recovery_triggers_resync() {
    let pod = Events::new();
    let user = Uuid::new_v4();
    let (_conn, mut rx) = pod.subscribe(user, None).await;

    let (_, mut healthy) = pod.subscribe(user, None).await;
    // Exceed the 64-frame bounded subscriber queue without blocking the publisher.
    for i in 0..80 {
        pod.deliver_local(user, StreamFrame::Change(format!(r#"{{"seq":{i}}}"#)))
            .await;
        assert!(matches!(healthy.try_recv(), Ok(StreamFrame::Change(_))));
    }

    let mut received = 0;
    while rx.try_recv().is_ok() {
        received += 1;
    }
    assert_eq!(received, 64);
    assert!(
        rx.is_closed(),
        "a gap must force the slow client to reconnect"
    );

    pod.broadcast_resync_all("pubsub-recovered").await;
    let frame = healthy.try_recv().unwrap();
    match frame {
        StreamFrame::ResyncRequired(body) => assert!(body.contains("pubsub-recovered")),
        other => panic!("expected ResyncRequired, got {other:?}"),
    }
}

#[tokio::test]
async fn full_queue_cannot_silently_lose_a_resync_request() {
    let pod = Events::new();
    let user = Uuid::new_v4();
    let (_, slow) = pod.subscribe(user, None).await;
    for _ in 0..slow.max_capacity() {
        pod.deliver_local(user, StreamFrame::Change("{}".into()))
            .await;
    }
    pod.broadcast_resync_all("pubsub-recovered").await;
    assert!(slow.is_closed());
}
