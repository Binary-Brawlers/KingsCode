//! Send Later scheduled messages: durable records, claims, reconciliation, deletion and
//! migration.

use std::fmt::Debug;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use kingscode_core::auth_store::NewAuthClient;
use kingscode_core::queue::NewQueuedMessage;
use kingscode_core::scheduled_messages::{USAGE_RESET_GRACE_MS, UnadmittedOutcome};
use kingscode_core::{CoreDb, CoreError, CoreStore};
use kingscode_protocol::{
    AttachmentRef, InteractionMode, ProjectAddParams, RuntimeMode, ScheduledMessage,
    ScheduledMessageDeliveryCause, ScheduledMessageDestination, ScheduledMessageError,
    ScheduledMessageErrorCode, ScheduledMessageListView, ScheduledMessageStatus,
    ScheduledMessageSubmission, ScheduledMessageTrigger, Thread, ThreadCreateParams, WorkspaceMode,
};

fn ok<T, E: Debug>(res: Result<T, E>, ctx: &str) -> T {
    match res {
        Ok(value) => value,
        Err(err) => panic!("{ctx}: {err:?}"),
    }
}

fn some<T>(opt: Option<T>, ctx: &str) -> T {
    match opt {
        Some(value) => value,
        None => panic!("{ctx}: unexpected None"),
    }
}

fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => match i64::try_from(duration.as_millis()) {
            Ok(value) => value,
            Err(_) => i64::MAX,
        },
        Err(_) => 0,
    }
}

async fn open_store(data: &tempfile::TempDir) -> CoreStore {
    CoreStore::new(ok(CoreDb::open(data.path()).await, "CoreDb::open"))
}

async fn add_project(store: &CoreStore, dir: &tempfile::TempDir) -> String {
    ok(
        store
            .add_project(ProjectAddParams {
                id: None,
                root_path: dir.path().to_string_lossy().into_owned(),
                name: None,
                setup_script: None,
            })
            .await,
        "add_project",
    )
    .id
}

async fn create_thread(store: &CoreStore, project_id: &str, id: Option<&str>) -> Thread {
    ok(
        store
            .create_thread(
                ThreadCreateParams {
                    id: id.map(str::to_string),
                    project_id: project_id.to_string(),
                    title: Some("Target".to_string()),
                    provider: None,
                    provider_agent_id: Some("opencode".to_string()),
                    model: None,
                    workspace_mode: None,
                    runtime_mode: None,
                    interaction_mode: None,
                    branch: None,
                    base_ref: None,
                    worktree_path: None,
                    start_from_origin: None,
                    initial_message: None,
                    worktree_submodules: None,
                    group: None,
                },
                "opencode",
            )
            .await,
        "create_thread",
    )
}

fn submission(text: &str) -> ScheduledMessageSubmission {
    ScheduledMessageSubmission {
        version: 1,
        text: text.to_string(),
        provider_text: None,
        context_json: None,
        attachments: Vec::new(),
        provider_agent_id: "opencode".to_string(),
        model: None,
        config_values: Vec::new(),
    }
}

fn at(send_at_ms: i64) -> ScheduledMessageTrigger {
    ScheduledMessageTrigger::At {
        send_at_ms,
        time_zone: "UTC".to_string(),
    }
}

fn reply(thread_id: &str) -> ScheduledMessageDestination {
    ScheduledMessageDestination::Thread {
        thread_id: thread_id.to_string(),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
    }
}

fn new_thread(thread_id: &str) -> ScheduledMessageDestination {
    ScheduledMessageDestination::NewThread {
        thread_id: thread_id.to_string(),
        title: Some("Later".to_string()),
        runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default,
        workspace_mode: WorkspaceMode::Local,
        branch: None,
        base_ref: None,
        worktree_path: None,
        start_from_origin: None,
        worktree_submodules: None,
    }
}

async fn create_message(
    store: &CoreStore,
    creator: &str,
    request_id: &str,
    project_id: &str,
    destination: &ScheduledMessageDestination,
    text: &str,
    due_at_ms: i64,
) -> ScheduledMessage {
    ok(
        store
            .create_scheduled_message(
                creator,
                request_id,
                project_id,
                destination,
                &at(due_at_ms),
                &submission(text),
            )
            .await,
        "create scheduled message",
    )
}

async fn claim_trigger(store: &CoreStore, message: &ScheduledMessage) -> ScheduledMessage {
    let due_at_ms = some(message.due_at_ms, "due time");
    some(
        ok(
            store
                .claim_scheduled_message_trigger(&message.id, due_at_ms)
                .await,
            "claim trigger",
        ),
        "claim winner",
    )
}

fn delivery_id(message: &ScheduledMessage) -> String {
    some(message.delivery.as_ref(), "delivery").id.clone()
}

async fn get_message(store: &CoreStore, id: &str) -> ScheduledMessage {
    ok(
        store.get_scheduled_message(id).await,
        "get scheduled message",
    )
}

async fn set_created_at(store: &CoreStore, project_id: &str, created_at_ms: i64) {
    ok(
        sqlx::query("UPDATE scheduled_messages SET created_at_ms = ? WHERE project_id = ?")
            .bind(created_at_ms)
            .bind(project_id)
            .execute(store.db().writer())
            .await,
        "set created_at",
    );
}

#[tokio::test]
async fn create_is_idempotent_per_creator_and_refuses_reused_content() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;

    let first = create_message(
        &store,
        "owner",
        "request-1",
        &project_id,
        &new_thread("reserved-a"),
        "hello",
        5_000,
    )
    .await;
    // A retried new-thread create has a fresh daemon-generated reservation, not new content.
    let retried_destination = new_thread("reserved-b");
    let retried = ok(
        store
            .create_scheduled_message(
                "owner",
                "request-1",
                &project_id,
                &retried_destination,
                &at(5_000),
                &submission("hello"),
            )
            .await,
        "retry create",
    );
    assert_eq!(retried.id, first.id);
    assert_eq!(retried.destination, first.destination);

    let reused = store
        .create_scheduled_message(
            "owner",
            "request-1",
            &project_id,
            &new_thread("reserved-c"),
            &at(5_000),
            &submission("different"),
        )
        .await;
    assert!(matches!(reused, Err(CoreError::RequestIdReused(_))));

    // After an edit, the request is still known by what it first asked for.
    ok(
        store
            .update_scheduled_message(
                "owner",
                &first.id,
                first.revision,
                None,
                None,
                Some(&submission("edited")),
            )
            .await,
        "edit",
    );
    let again = async |text: &str| {
        store
            .create_scheduled_message(
                "owner",
                "request-1",
                &project_id,
                &new_thread("reserved-again"),
                &at(5_000),
                &submission(text),
            )
            .await
    };
    let known = ok(again("hello").await, "retry after an edit");
    assert_eq!(
        (known.id, known.submission.text.as_str()),
        (first.id, "edited")
    );
    for other in ["different", "edited"] {
        assert!(matches!(
            again(other).await,
            Err(CoreError::RequestIdReused(_))
        ));
    }
    assert!(
        store
            .create_scheduled_message(
                "another-creator",
                "request-1",
                &project_id,
                &new_thread("reserved-d"),
                &at(5_000),
                &submission("hello"),
            )
            .await
            .is_ok()
    );

    // Concurrent creates with the same request ID and content settle on one row.
    let left = async {
        store
            .create_scheduled_message(
                "owner",
                "request-2",
                &project_id,
                &new_thread("reserved-e"),
                &at(6_000),
                &submission("same"),
            )
            .await
    };
    let right = async {
        store
            .create_scheduled_message(
                "owner",
                "request-2",
                &project_id,
                &new_thread("reserved-f"),
                &at(6_000),
                &submission("same"),
            )
            .await
    };
    let (left, right) = tokio::join!(left, right);
    let left = ok(left, "concurrent left");
    let right = ok(right, "concurrent right");
    assert_eq!(left.id, right.id);

    // Concurrent different content: exactly one wins.
    let left = async {
        store
            .create_scheduled_message(
                "owner",
                "request-3",
                &project_id,
                &new_thread("reserved-g"),
                &at(7_000),
                &submission("one"),
            )
            .await
    };
    let right = async {
        store
            .create_scheduled_message(
                "owner",
                "request-3",
                &project_id,
                &new_thread("reserved-h"),
                &at(7_000),
                &submission("two"),
            )
            .await
    };
    let (left, right) = tokio::join!(left, right);
    let winners = [left.is_ok(), right.is_ok()];
    assert_eq!(winners.iter().filter(|won| **won).count(), 1);
    let loser = if left.is_ok() { right } else { left };
    assert!(matches!(loser, Err(CoreError::RequestIdReused(_))));
}

#[tokio::test]
async fn one_of_timer_send_now_and_cancel_wins_the_claim() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    let message = create_message(
        &store,
        "owner",
        "race",
        &project_id,
        &reply(&thread.id),
        "race",
        5_000,
    )
    .await;

    let timer = store.claim_scheduled_message_trigger(&message.id, 5_000);
    let send_now = store.claim_scheduled_message_now(&message.id, 1);
    let cancel = store.cancel_scheduled_message(&message.id, 1);
    let (timer, send_now, cancel) = tokio::join!(timer, send_now, cancel);
    let timer_won = matches!(timer, Ok(Some(_)));
    let send_now_won = send_now.is_ok();
    let cancel_won = cancel.is_ok();
    assert_eq!(
        [timer_won, send_now_won, cancel_won]
            .iter()
            .filter(|won| **won)
            .count(),
        1
    );

    let stored = ok(store.get_scheduled_message(&message.id).await, "get");
    assert_eq!(stored.revision, 2);
    if cancel_won {
        assert_eq!(stored.status, ScheduledMessageStatus::Cancelled);
        assert!(stored.delivery.is_none());
    } else {
        assert_eq!(stored.status, ScheduledMessageStatus::Dispatching);
        let delivery = some(stored.delivery.as_ref(), "delivery");
        assert_eq!(delivery.attempt, 1);
        let expected_cause = if timer_won {
            ScheduledMessageDeliveryCause::Trigger
        } else {
            ScheduledMessageDeliveryCause::SendNow
        };
        assert_eq!(delivery.cause, expected_cause);
    }
}

#[tokio::test]
async fn stale_revisions_and_claimed_messages_are_distinguished_and_rescheduling_recovers() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    let message = create_message(
        &store,
        "owner",
        "revisions",
        &project_id,
        &reply(&thread.id),
        "first",
        10_000,
    )
    .await;
    let future = now_ms() + 600_000;

    assert!(matches!(
        store
            .update_scheduled_message("owner", &message.id, 99, None, Some(&at(future)), None)
            .await,
        Err(CoreError::RevisionConflict(_))
    ));
    assert!(matches!(
        store.cancel_scheduled_message(&message.id, 99).await,
        Err(CoreError::RevisionConflict(_))
    ));
    assert!(matches!(
        store.claim_scheduled_message_now(&message.id, 99).await,
        Err(CoreError::RevisionConflict(_))
    ));

    let updated = ok(
        store
            .update_scheduled_message(
                "owner",
                &message.id,
                1,
                None,
                Some(&at(future)),
                Some(&submission("edited")),
            )
            .await,
        "update",
    );
    assert_eq!(updated.revision, 2);
    assert_eq!(updated.due_at_ms, Some(future));
    assert_eq!(updated.submission.text, "edited");
    assert!(matches!(
        store.cancel_scheduled_message(&message.id, 1).await,
        Err(CoreError::RevisionConflict(_))
    ));

    let missed = create_message(
        &store,
        "owner",
        "missed",
        &project_id,
        &reply(&thread.id),
        "missed",
        11_000,
    )
    .await;
    // The scheduler saw another deadline than the one the message has now: it was rescheduled.
    assert!(!ok(
        store
            .mark_scheduled_message_missed(&missed.id, 10_500)
            .await,
        "mark a rescheduled message missed"
    ));
    assert!(ok(
        store
            .mark_scheduled_message_missed(&missed.id, 11_000)
            .await,
        "mark missed"
    ));
    assert!(!ok(
        store
            .mark_scheduled_message_missed(&missed.id, 11_000)
            .await,
        "mark missed twice"
    ));
    let missed = ok(store.get_scheduled_message(&missed.id).await, "get missed");
    assert_eq!(missed.status, ScheduledMessageStatus::Missed);
    assert_eq!(missed.revision, 2);
    let rescheduled = ok(
        store
            .update_scheduled_message(
                "owner",
                &missed.id,
                missed.revision,
                None,
                Some(&at(future)),
                None,
            )
            .await,
        "reschedule missed",
    );
    assert_eq!(rescheduled.status, ScheduledMessageStatus::Pending);
    assert!(rescheduled.error.is_none());

    let claimed = claim_trigger(&store, &updated).await;
    assert_eq!(claimed.status, ScheduledMessageStatus::Dispatching);
    assert_eq!(claimed.revision, 3);
    let error = ScheduledMessageError {
        code: ScheduledMessageErrorCode::PermissionChanged,
        message: "Thread modes changed.".to_string(),
    };
    assert!(ok(
        store
            .settle_unadmitted_delivery(
                &delivery_id(&claimed),
                &UnadmittedOutcome::NeedsReview(error.clone()),
            )
            .await,
        "mark needs review"
    ));
    let review = ok(store.get_scheduled_message(&message.id).await, "get review");
    assert_eq!(review.status, ScheduledMessageStatus::NeedsReview);
    assert_eq!(review.error.as_ref().map(|err| err.code), Some(error.code));
    assert!(
        store
            .update_scheduled_message(
                "owner",
                &message.id,
                review.revision,
                None,
                Some(&at(future)),
                None
            )
            .await
            .is_ok()
    );
    let after = ok(store.get_scheduled_message(&message.id).await, "get after");
    assert_eq!(after.status, ScheduledMessageStatus::Pending);
    assert!(after.error.is_none());

    let claimed_for_conflict = claim_trigger(&store, &rescheduled).await;
    assert!(matches!(
        store
            .update_scheduled_message(
                "owner",
                &claimed_for_conflict.id,
                claimed_for_conflict.revision,
                None,
                None,
                None
            )
            .await,
        Err(CoreError::AlreadyClaimed(_))
    ));
    assert!(matches!(
        store
            .cancel_scheduled_message(&claimed_for_conflict.id, claimed_for_conflict.revision)
            .await,
        Err(CoreError::AlreadyClaimed(_))
    ));
}

#[tokio::test]
async fn list_and_due_ids_order_ties_consistently_and_paginate_without_gaps() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;

    for (index, due) in [30_000_i64, 10_000, 20_000, 10_000, 10_000]
        .into_iter()
        .enumerate()
    {
        let request = format!("order-{index}");
        let _ = create_message(
            &store,
            "owner",
            &request,
            &project_id,
            &reply(&thread.id),
            "order",
            due,
        )
        .await;
    }
    set_created_at(&store, &project_id, 42).await;

    let due_ids = ok(
        store.due_scheduled_messages(30_000).await,
        "due scheduled messages",
    );
    let due_ids: Vec<String> = due_ids.into_iter().map(|(id, _)| id).collect();
    let (all, _) = ok(
        store
            .list_scheduled_messages(
                Some(&project_id),
                None,
                ScheduledMessageListView::Upcoming,
                Some(100),
                None,
            )
            .await,
        "list all",
    );
    let all_ids: Vec<String> = all.iter().map(|message| message.id.clone()).collect();
    assert_eq!(due_ids, all_ids);
    let due_values: Vec<Option<i64>> = all.iter().map(|message| message.due_at_ms).collect();
    assert_eq!(
        due_values,
        vec![
            Some(10_000),
            Some(10_000),
            Some(10_000),
            Some(20_000),
            Some(30_000)
        ]
    );
    let tie_ids = all_ids.iter().take(3).cloned().collect::<Vec<String>>();
    let mut sorted_tie_ids = tie_ids.clone();
    sorted_tie_ids.sort();
    assert_eq!(tie_ids, sorted_tie_ids);

    let mut collected = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let (page, next) = ok(
            store
                .list_scheduled_messages(
                    Some(&project_id),
                    None,
                    ScheduledMessageListView::Upcoming,
                    Some(2),
                    cursor.as_deref(),
                )
                .await,
            "list page",
        );
        assert!(page.len() <= 2);
        for message in page {
            let id = message.id.clone();
            assert!(!collected.contains(&id));
            collected.push(id);
        }
        match next {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    assert_eq!(collected, all_ids);

    let next_due = ok(store.next_scheduled_message_due_at().await, "next due at");
    assert_eq!(next_due, Some(10_000));
    let first_id = match all_ids.first() {
        Some(id) => id.clone(),
        None => panic!("expected a due message"),
    };
    ok(
        store.mark_scheduled_message_missed(&first_id, 10_000).await,
        "miss first",
    );
    let missed = get_message(&store, &first_id).await;
    assert_eq!(missed.status, ScheduledMessageStatus::Missed);
}

#[tokio::test]
async fn delete_thread_settles_replies_reserved_ids_and_queued_deliveries() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;

    let reply_thread = create_thread(&store, &project_id, None).await;
    let reply_message = create_message(
        &store,
        "owner",
        "delete-reply",
        &project_id,
        &reply(&reply_thread.id),
        "reply",
        20_000,
    )
    .await;
    let deleted = ok(
        store.delete_thread(&reply_thread.id).await,
        "delete reply thread",
    );
    assert!(deleted);
    let stored = ok(
        store.get_scheduled_message(&reply_message.id).await,
        "get reply",
    );
    assert_eq!(stored.status, ScheduledMessageStatus::Cancelled);
    assert_eq!(
        stored.error.as_ref().map(|err| err.code),
        Some(ScheduledMessageErrorCode::TargetDeleted)
    );

    let reserved_id = "reserved-thread-id";
    let reserved_message = create_message(
        &store,
        "owner",
        "delete-reserved",
        &project_id,
        &new_thread(reserved_id),
        "reserved",
        21_000,
    )
    .await;
    let reserved_thread = create_thread(&store, &project_id, Some(reserved_id)).await;
    assert_eq!(reserved_thread.id, reserved_id);
    let deleted = ok(
        store.delete_thread(reserved_id).await,
        "delete reserved thread",
    );
    assert!(deleted);
    let stored = ok(
        store.get_scheduled_message(&reserved_message.id).await,
        "get reserved",
    );
    assert_eq!(stored.status, ScheduledMessageStatus::Cancelled);
    assert_eq!(
        stored.error.as_ref().map(|err| err.code),
        Some(ScheduledMessageErrorCode::TargetDeleted)
    );

    let queued_thread = create_thread(&store, &project_id, None).await;
    let queued_message = create_message(
        &store,
        "owner",
        "delete-queued",
        &project_id,
        &reply(&queued_thread.id),
        "queued",
        22_000,
    )
    .await;
    let claimed = claim_trigger(&store, &queued_message).await;
    let delivery = some(claimed.delivery.as_ref(), "delivery");
    let queued = ok(
        store
            .enqueue_message(
                &queued_thread.id,
                NewQueuedMessage {
                    text: "queued".to_string(),
                    scheduled_delivery_id: Some(delivery.id.clone()),
                    ..NewQueuedMessage::default()
                },
                false,
            )
            .await,
        "enqueue",
    );
    let changed = ok(
        store.reconcile_scheduled_deliveries().await,
        "reconcile queued",
    );
    assert!(changed.contains(&queued_message.id));
    let stored = ok(
        store.get_scheduled_message(&queued_message.id).await,
        "get queued",
    );
    assert_eq!(stored.status, ScheduledMessageStatus::Queued);

    let deleted = ok(
        store.delete_thread(&queued_thread.id).await,
        "delete queued thread",
    );
    assert!(deleted);
    let stored = ok(
        store.get_scheduled_message(&queued_message.id).await,
        "get removed",
    );
    assert_eq!(stored.status, ScheduledMessageStatus::RemovedFromQueue);
    let queue = ok(
        store.list_queued_messages(&queued_thread.id).await,
        "list queue",
    );
    assert!(queue.iter().all(|item| item.id != queued.id));
}

#[tokio::test]
async fn reconcile_derives_admitted_and_removed_states_idempotently() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;

    let mut messages = Vec::new();
    for index in 0..6 {
        messages.push(
            create_message(
                &store,
                "owner",
                &format!("reconcile-{index}"),
                &project_id,
                &reply(&thread.id),
                "reconcile",
                30_000 + index,
            )
            .await,
        );
    }
    let mut claims = Vec::new();
    for message in &messages {
        claims.push(claim_trigger(&store, message).await);
    }
    let mut claims_iter = claims.into_iter();
    let queued = some(claims_iter.next(), "queued claim");
    let running = some(claims_iter.next(), "running claim");
    let completed = some(claims_iter.next(), "completed claim");
    let failed = some(claims_iter.next(), "failed claim");
    let removed = some(claims_iter.next(), "removed claim");
    let dispatching = some(claims_iter.next(), "dispatching claim");
    let queued_delivery = some(queued.delivery.as_ref(), "queued delivery");
    let running_delivery = some(running.delivery.as_ref(), "running delivery");
    let completed_delivery = some(completed.delivery.as_ref(), "completed delivery");
    let failed_delivery = some(failed.delivery.as_ref(), "failed delivery");
    let removed_delivery = some(removed.delivery.as_ref(), "removed delivery");
    let dispatching_delivery = some(dispatching.delivery.as_ref(), "dispatching delivery");

    let queue_item = ok(
        store
            .enqueue_message(
                &thread.id,
                NewQueuedMessage {
                    text: "queued".to_string(),
                    scheduled_delivery_id: Some(queued_delivery.id.clone()),
                    ..NewQueuedMessage::default()
                },
                false,
            )
            .await,
        "enqueue queued",
    );
    let removed_queue_item = ok(
        store
            .enqueue_message(
                &thread.id,
                NewQueuedMessage {
                    text: "removed".to_string(),
                    scheduled_delivery_id: Some(removed_delivery.id.clone()),
                    ..NewQueuedMessage::default()
                },
                false,
            )
            .await,
        "enqueue removed",
    );
    let running_turn = ok(
        store
            .create_turn(&thread.id, Some(&running_delivery.id))
            .await,
        "create running turn",
    );
    let completed_turn = ok(
        store
            .create_turn(&thread.id, Some(&completed_delivery.id))
            .await,
        "create completed turn",
    );
    let failed_turn = ok(
        store
            .create_turn(&thread.id, Some(&failed_delivery.id))
            .await,
        "create failed turn",
    );

    let changed = ok(
        store.reconcile_scheduled_deliveries().await,
        "first reconcile",
    );
    for expected in [
        &queued.id,
        &running.id,
        &completed.id,
        &failed.id,
        &removed.id,
    ] {
        assert!(changed.contains(expected));
    }
    assert!(!changed.contains(&dispatching.id));
    assert!(
        ok(
            store.reconcile_scheduled_deliveries().await,
            "idempotent reconcile"
        )
        .is_empty()
    );

    let queued_now = get_message(&store, &queued.id).await;
    assert_eq!(queued_now.status, ScheduledMessageStatus::Queued);
    let queued_delivery_now = some(queued_now.delivery.as_ref(), "queued delivery now");
    assert_eq!(
        queued_delivery_now.queued_message_id.as_deref(),
        Some(queue_item.id.as_str())
    );
    assert!(queued_delivery_now.admitted_at_ms.is_some());
    assert_eq!(
        queued_delivery_now.thread_id.as_deref(),
        Some(thread.id.as_str())
    );

    let running_now = get_message(&store, &running.id).await;
    assert_eq!(running_now.status, ScheduledMessageStatus::Running);
    let running_delivery_now = some(running_now.delivery.as_ref(), "running delivery now");
    assert_eq!(
        running_delivery_now.turn_id.as_deref(),
        Some(running_turn.id.as_str())
    );
    assert_eq!(
        running_delivery_now.started_at_ms,
        Some(running_turn.started_at_ms)
    );

    let completed_now = get_message(&store, &completed.id).await;
    assert_eq!(completed_now.status, ScheduledMessageStatus::Running);

    let finished_at = now_ms();
    ok(
        sqlx::query("UPDATE turns SET status = 'completed', finished_at_ms = ? WHERE id = ?")
            .bind(finished_at)
            .bind(&completed_turn.id)
            .execute(store.db().writer())
            .await,
        "complete turn",
    );
    ok(
        sqlx::query("UPDATE turns SET status = 'failed', finished_at_ms = ? WHERE id = ?")
            .bind(finished_at)
            .bind(&failed_turn.id)
            .execute(store.db().writer())
            .await,
        "fail turn",
    );
    assert!(ok(
        store
            .remove_queued_message(&thread.id, &removed_queue_item.id)
            .await,
        "remove queued"
    ));

    let changed = ok(
        store.reconcile_scheduled_deliveries().await,
        "second reconcile",
    );
    assert!(changed.contains(&completed.id));
    assert!(changed.contains(&failed.id));
    assert!(changed.contains(&removed.id));
    assert!(!changed.contains(&running.id));
    assert!(!changed.contains(&queued.id));
    assert!(
        ok(
            store.reconcile_scheduled_deliveries().await,
            "idempotent reconcile again"
        )
        .is_empty()
    );

    let completed_now = get_message(&store, &completed.id).await;
    assert_eq!(completed_now.status, ScheduledMessageStatus::Completed);
    let completed_delivery_now = some(completed_now.delivery.as_ref(), "completed delivery");
    assert_eq!(completed_delivery_now.finished_at_ms, Some(finished_at));

    let failed_now = get_message(&store, &failed.id).await;
    assert_eq!(failed_now.status, ScheduledMessageStatus::AgentFailed);
    assert_eq!(
        some(failed_now.delivery.as_ref(), "failed delivery").finished_at_ms,
        Some(finished_at)
    );

    let removed_now = get_message(&store, &removed.id).await;
    assert_eq!(removed_now.status, ScheduledMessageStatus::RemovedFromQueue);
    assert!(
        some(removed_now.delivery.as_ref(), "removed delivery")
            .finished_at_ms
            .is_some()
    );

    let dispatching_now = get_message(&store, &dispatching.id).await;
    assert_eq!(dispatching_now.status, ScheduledMessageStatus::Dispatching);
    let dispatching_delivery_now = some(
        dispatching_now.delivery.as_ref(),
        "dispatching delivery now",
    );
    assert_eq!(dispatching_delivery_now.id, dispatching_delivery.id);

    let (history, _) = ok(
        store
            .list_scheduled_messages(
                Some(&project_id),
                None,
                ScheduledMessageListView::History,
                Some(100),
                None,
            )
            .await,
        "list history",
    );
    let history_ids: Vec<&str> = history.iter().map(|item| item.id.as_str()).collect();
    assert!(history_ids.contains(&completed.id.as_str()));
    assert!(history_ids.contains(&failed.id.as_str()));
    assert!(history_ids.contains(&removed.id.as_str()));
    assert!(!history_ids.contains(&queued.id.as_str()));
}

#[tokio::test]
async fn a_delivery_is_only_given_up_while_nothing_carries_it_and_it_is_the_latest() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    let internal = UnadmittedOutcome::NeedsReview(ScheduledMessageError {
        code: ScheduledMessageErrorCode::Internal,
        message: "The agent did not answer.".to_string(),
    });

    let message = create_message(
        &store,
        "owner",
        "settle",
        &project_id,
        &reply(&thread.id),
        "settle",
        10_000,
    )
    .await;
    let first = claim_trigger(&store, &message).await;
    assert_eq!(
        ok(store.unadmitted_scheduled_messages().await, "unadmitted").len(),
        1
    );
    assert!(ok(
        store
            .settle_unadmitted_delivery(&delivery_id(&first), &internal)
            .await,
        "give up the first attempt"
    ));
    let review = get_message(&store, &message.id).await;
    let second = ok(
        store
            .claim_scheduled_message_now(&message.id, review.revision)
            .await,
        "send now",
    );
    assert_eq!(some(second.delivery.as_ref(), "delivery").attempt, 2);
    // A late result of the first attempt must not touch the second.
    assert!(!ok(
        store
            .settle_unadmitted_delivery(&delivery_id(&first), &internal)
            .await,
        "stale attempt"
    ));

    // The send reported an error after its turn was stored: it was sent.
    ok(
        store
            .create_turn(&thread.id, Some(&delivery_id(&second)))
            .await,
        "turn",
    );
    assert!(!ok(
        store
            .settle_unadmitted_delivery(&delivery_id(&second), &internal)
            .await,
        "give up a sent message"
    ));
    assert!(ok(store.unadmitted_scheduled_messages().await, "unadmitted").is_empty());
    ok(store.reconcile_scheduled_deliveries().await, "reconcile");
    assert_eq!(
        get_message(&store, &message.id).await.status,
        ScheduledMessageStatus::Running
    );

    // Deleting the thread under a running message ends it.
    ok(store.delete_thread(&thread.id).await, "delete thread");
    let stored = get_message(&store, &message.id).await;
    assert_eq!(stored.status, ScheduledMessageStatus::Interrupted);
    assert_eq!(
        stored.error.map(|error| error.code),
        Some(ScheduledMessageErrorCode::TargetDeleted)
    );
}

#[tokio::test]
async fn a_message_taken_out_of_the_queue_is_not_sent_again() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    let enqueue = async |request_id: &str, destination: ScheduledMessageDestination| {
        let message = create_message(
            &store,
            "owner",
            request_id,
            &project_id,
            &destination,
            "queued",
            10_000,
        )
        .await;
        let delivery_id = delivery_id(&claim_trigger(&store, &message).await);
        let queued = ok(
            store
                .enqueue_message(
                    &thread.id,
                    NewQueuedMessage {
                        text: "queued".to_string(),
                        scheduled_delivery_id: Some(delivery_id.clone()),
                        ..NewQueuedMessage::default()
                    },
                    false,
                )
                .await,
            "enqueue",
        );
        (message.id, delivery_id, queued.id)
    };

    // By the user, before anything looked at the queue.
    let (message_id, delivery_id, queued_id) = enqueue("removed", reply(&thread.id)).await;
    ok(
        store.remove_queued_message(&thread.id, &queued_id).await,
        "remove",
    );
    assert!(ok(store.unadmitted_scheduled_messages().await, "unadmitted").is_empty());
    assert!(!ok(
        store
            .settle_unadmitted_delivery(&delivery_id, &UnadmittedOutcome::Missed)
            .await,
        "settle"
    ));
    ok(store.reconcile_scheduled_deliveries().await, "reconcile");
    assert_eq!(
        get_message(&store, &message_id).await.status,
        ScheduledMessageStatus::RemovedFromQueue
    );
    // A retry that read it before it was queued must neither queue nor start it again.
    let requeued = store
        .enqueue_message(
            &thread.id,
            NewQueuedMessage {
                text: "queued".to_string(),
                scheduled_delivery_id: Some(delivery_id.clone()),
                ..NewQueuedMessage::default()
            },
            false,
        )
        .await;
    assert!(matches!(
        requeued,
        Err(CoreError::ScheduledDeliveryAlreadyStarted(_))
    ));
    assert!(matches!(
        store.create_turn(&thread.id, Some(&delivery_id)).await,
        Err(CoreError::ScheduledDeliveryAlreadyStarted(_))
    ));
    // A start that read the message before it went must not take it for an ordinary one.
    assert!(matches!(
        store
            .queued_message_scheduled_delivery_id(&thread.id, &queued_id)
            .await,
        Err(CoreError::NotFound(_))
    ));

    // Because the thread now lets the agent do more than the user agreed to.
    let asked_first = ScheduledMessageDestination::Thread {
        thread_id: thread.id.clone(),
        runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default,
    };
    let (message_id, delivery_id, queued_id) = enqueue("held", asked_first).await;
    let now = (RuntimeMode::FullAccess, InteractionMode::Default);
    assert!(matches!(
        store.check_scheduled_delivery(&delivery_id, now).await,
        Err(CoreError::ScheduledPermissionLoosened)
    ));
    ok(
        store
            .hold_queued_scheduled_message(
                &thread.id,
                &queued_id,
                &delivery_id,
                &CoreError::ScheduledPermissionLoosened,
            )
            .await,
        "hold",
    );
    ok(store.reconcile_scheduled_deliveries().await, "reconcile");
    let held = get_message(&store, &message_id).await;
    assert_eq!(held.status, ScheduledMessageStatus::NeedsReview);
    assert_eq!(
        held.error.map(|error| error.code),
        Some(ScheduledMessageErrorCode::PermissionChanged)
    );
    let again = ok(
        store
            .claim_scheduled_message_now(&message_id, held.revision)
            .await,
        "send now",
    );
    let again = some(again.delivery, "second delivery").id;
    ok(
        store.accept_scheduled_delivery_modes(&again, now).await,
        "accept",
    );
    ok(
        store.check_scheduled_delivery(&again, now).await,
        "accepted modes",
    );
}

#[tokio::test]
async fn a_revoked_client_no_longer_answers_for_its_messages() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    ok(
        store
            .insert_auth_client(NewAuthClient {
                id: "phone".to_string(),
                label: "Phone".to_string(),
                client_surface: "mobile".to_string(),
                token_hash: "hash".to_string(),
                scopes_json: "[]".to_string(),
                peer_environment_id: None,
                mcp_access_json: None,
                created_at_ms: 1,
                expires_at_ms: None,
            })
            .await,
        "client",
    );
    let message = create_message(
        &store,
        "client:phone",
        "phone",
        &project_id,
        &reply(&thread.id),
        "from the phone",
        10_000,
    )
    .await;
    let revoked = async || {
        ok(
            store.scheduled_message_access_revoked(&message.id).await,
            "revoked",
        )
    };
    assert!(!revoked().await);
    // A reply's thread is not reserved, unlike the one a message is going to start.
    let reserved = async |id: &str| ok(store.is_reserved_thread_id(id).await, "reserved");
    assert!(!reserved(&thread.id).await);
    create_message(
        &store,
        "owner",
        "new",
        &project_id,
        &new_thread("its-own"),
        "in a new thread",
        10_000,
    )
    .await;
    assert!(reserved("its-own").await);

    ok(store.revoke_auth_client("phone", 2).await, "revoke");
    assert!(revoked().await);
    // Someone else approves it.
    ok(
        store
            .update_scheduled_message(
                "owner",
                &message.id,
                message.revision,
                None,
                Some(&at(20_000)),
                None,
            )
            .await,
        "reschedule",
    );
    assert!(!revoked().await);
}

#[tokio::test]
async fn a_message_after_a_turn_waits_for_exactly_that_turn_to_succeed() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let target = create_thread(&store, &project_id, None).await;

    let mut waiting = Vec::new();
    for outcome in ["completed", "failed", "deleted"] {
        let source = create_thread(&store, &project_id, None).await;
        let turn = ok(store.create_turn(&source.id, None).await, "source turn");
        let message = ok(
            store
                .create_scheduled_message(
                    "owner",
                    outcome,
                    &project_id,
                    &reply(&target.id),
                    &ScheduledMessageTrigger::AfterTurn {
                        source_thread_id: source.id.clone(),
                        source_turn_id: turn.id.clone(),
                    },
                    &submission("after"),
                )
                .await,
            "create after turn",
        );
        assert_eq!(message.due_at_ms, None);
        waiting.push((outcome, source, turn, message));
    }
    assert!(
        ok(
            store.resolve_scheduled_message_sources().await,
            "resolve while running"
        )
        .is_empty()
    );

    for (outcome, source, turn, message) in waiting {
        if outcome == "deleted" {
            ok(store.delete_thread(&source.id).await, "delete source");
        } else {
            ok(
                sqlx::query("UPDATE turns SET status = ?, finished_at_ms = 77 WHERE id = ?")
                    .bind(outcome)
                    .bind(&turn.id)
                    .execute(store.db().writer())
                    .await,
                "end source turn",
            );
        }
        assert_eq!(
            ok(
                store.resolve_scheduled_message_sources().await,
                "resolve ended"
            ),
            vec![message.id.clone()]
        );
        let stored = get_message(&store, &message.id).await;
        let expected = match outcome {
            "completed" => (ScheduledMessageStatus::Pending, Some(77), None),
            "failed" => (
                ScheduledMessageStatus::NeedsReview,
                None,
                Some(ScheduledMessageErrorCode::SourceFailed),
            ),
            _ => (
                ScheduledMessageStatus::NeedsReview,
                None,
                Some(ScheduledMessageErrorCode::SourceUnavailable),
            ),
        };
        assert_eq!(
            (
                stored.status,
                stored.due_at_ms,
                stored.error.map(|error| error.code)
            ),
            expected,
            "{outcome}"
        );
    }
}

#[tokio::test]
async fn a_message_for_a_usage_reset_follows_it_and_replaces_auto_resume() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    let turn = ok(store.create_turn(&thread.id, None).await, "limited turn");
    let reset_at_ms = now_ms() + 600_000;
    let set_reset = async |reset_at_ms: i64| {
        ok(
            sqlx::query(
                "UPDATE threads SET usage_limit_turn_id = ?, usage_limit_reset_at_ms = ? \
                 WHERE id = ?",
            )
            .bind(&turn.id)
            .bind(reset_at_ms)
            .bind(&thread.id)
            .execute(store.db().writer())
            .await,
            "limit thread",
        );
    };
    set_reset(reset_at_ms).await;
    let after_reset = ScheduledMessageTrigger::UsageReset {
        provider_instance_id: "opencode".to_string(),
        limit_id: None,
        source_thread_id: Some(thread.id.clone()),
        source_turn_id: Some(turn.id.clone()),
        expected_at_ms: reset_at_ms,
    };
    // Too late: the automatic continuation already took this limit.
    let set_resuming = async |resuming: bool| {
        ok(
            sqlx::query("UPDATE threads SET limit_resume_pending = ? WHERE id = ?")
                .bind(resuming)
                .bind(&thread.id)
                .execute(store.db().writer())
                .await,
            "set resuming",
        );
    };
    set_resuming(true).await;
    assert!(matches!(
        store
            .create_scheduled_message(
                "owner",
                "too-late",
                &project_id,
                &reply(&thread.id),
                &after_reset,
                &submission("too late"),
            )
            .await,
        Err(CoreError::InvalidInput(_))
    ));
    set_resuming(false).await;
    let resumable = async || {
        ok(
            store.list_usage_limit_resume_candidates(&[]).await,
            "resume candidates",
        )
        .len()
    };
    assert_eq!(resumable().await, 1);

    let message = ok(
        store
            .create_scheduled_message(
                "owner",
                "reset",
                &project_id,
                &reply(&thread.id),
                &after_reset,
                &submission("after the reset"),
            )
            .await,
        "create usage reset",
    );
    assert_eq!(message.due_at_ms, Some(reset_at_ms + USAGE_RESET_GRACE_MS));
    assert_eq!(resumable().await, 0);

    // The agent corrected the reset time.
    let revised = reset_at_ms + 60_000;
    set_reset(revised).await;
    ok(
        store.resolve_scheduled_message_sources().await,
        "follow the reset",
    );
    let message = get_message(&store, &message.id).await;
    assert_eq!(message.due_at_ms, Some(revised + USAGE_RESET_GRACE_MS));
    assert_eq!(
        ok(
            store.pending_usage_reset_at("opencode", now_ms()).await,
            "pending reset"
        ),
        Some(revised)
    );

    // Still limited when it came due: it waits again and the attempt says why.
    let claimed = claim_trigger(&store, &message).await;
    assert!(ok(
        store
            .settle_unadmitted_delivery(
                &delivery_id(&claimed),
                &UnadmittedOutcome::Postponed {
                    due_at_ms: revised + 90_000
                },
            )
            .await,
        "postpone"
    ));
    ok(
        store.resolve_scheduled_message_sources().await,
        "keep the postponed time",
    );
    let postponed = get_message(&store, &message.id).await;
    assert_eq!(postponed.status, ScheduledMessageStatus::Pending);
    assert_eq!(postponed.due_at_ms, Some(revised + 90_000));
    assert!(postponed.error.is_none());
    assert_eq!(
        some(postponed.delivery.as_ref(), "delivery")
            .error
            .as_ref()
            .map(|error| error.code),
        Some(ScheduledMessageErrorCode::UsageStillLimited)
    );
    assert_eq!(
        ok(
            store.scheduled_message_postponements(&message.id).await,
            "postponements"
        ),
        1
    );

    ok(
        store
            .cancel_scheduled_message(&message.id, postponed.revision)
            .await,
        "cancel",
    );
    assert_eq!(resumable().await, 1);
}

#[tokio::test]
async fn an_unsent_message_keeps_its_uploads_and_history_is_newest_first_until_pruned() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    let blob = ok(
        store
            .store_blob_with_id("upload-1", None, "image", "image/png", b"png")
            .await,
        "store upload",
    );
    let mut with_upload = submission("look at this");
    with_upload.version = 2;
    with_upload.attachments = vec![AttachmentRef {
        id: blob.id.clone(),
        name: "shot.png".to_string(),
        mime_type: "image/png".to_string(),
        size_bytes: 3,
        path: None,
    }];
    let create = async |request: &str, submission: &ScheduledMessageSubmission| {
        store
            .create_scheduled_message(
                "owner",
                request,
                &project_id,
                &reply(&thread.id),
                &at(10_000),
                submission,
            )
            .await
    };
    let message = ok(create("upload", &with_upload).await, "create with upload");
    let mut gone = with_upload.clone();
    if let Some(attachment) = gone.attachments.first_mut() {
        attachment.id = "never-uploaded".to_string();
    }
    assert!(matches!(
        create("gone", &gone).await,
        Err(CoreError::InvalidInput(_))
    ));

    assert!(!ok(
        store.delete_unbound_blob(&blob.id).await,
        "delete a held upload"
    ));
    ok(
        store
            .cancel_scheduled_message(&message.id, message.revision)
            .await,
        "cancel",
    );
    assert!(ok(
        store.delete_unbound_blob(&blob.id).await,
        "delete a released upload"
    ));

    let later = ok(create("later", &submission("later")).await, "create later");
    ok(
        store
            .cancel_scheduled_message(&later.id, later.revision)
            .await,
        "cancel later",
    );
    for (id, updated_at_ms) in [(&message.id, 100), (&later.id, 200)] {
        ok(
            sqlx::query("UPDATE scheduled_messages SET updated_at_ms = ? WHERE id = ?")
                .bind(updated_at_ms)
                .bind(id)
                .execute(store.db().writer())
                .await,
            "set updated_at",
        );
    }
    let history = async |cursor: Option<&str>| {
        ok(
            store
                .list_scheduled_messages(
                    None,
                    None,
                    ScheduledMessageListView::History,
                    Some(1),
                    cursor,
                )
                .await,
            "history",
        )
    };
    let (first, cursor) = history(None).await;
    let (second, end) = history(cursor.as_deref()).await;
    let ids: Vec<&str> = first
        .iter()
        .chain(&second)
        .map(|message| message.id.as_str())
        .collect();
    assert_eq!(ids, [later.id.as_str(), message.id.as_str()]);
    assert_eq!(end, None);

    let open = ok(create("open", &submission("open")).await, "create open");
    assert_eq!(
        ok(store.prune_scheduled_message_history(150).await, "prune"),
        1
    );
    assert!(matches!(
        store.get_scheduled_message(&message.id).await,
        Err(CoreError::NotFound(_))
    ));
    assert!(matches!(
        store.delete_scheduled_message(&open.id).await,
        Err(CoreError::InvalidState(_))
    ));
}

#[tokio::test]
async fn unique_scheduled_delivery_id_blocks_a_second_turn() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let store = open_store(&data).await;
    let project_id = add_project(&store, &proj).await;
    let thread = create_thread(&store, &project_id, None).await;
    let message = create_message(
        &store,
        "owner",
        "unique-turn",
        &project_id,
        &reply(&thread.id),
        "once",
        40_000,
    )
    .await;
    let claimed = claim_trigger(&store, &message).await;
    let delivery = some(claimed.delivery.as_ref(), "delivery");

    let first = ok(
        store.create_turn(&thread.id, Some(&delivery.id)).await,
        "first turn",
    );
    let second = store.create_turn(&thread.id, Some(&delivery.id)).await;
    assert!(matches!(
        second,
        Err(CoreError::ScheduledDeliveryAlreadyStarted(_))
    ));
    let turns = ok(store.list_turns(&thread.id).await, "list turns");
    assert_eq!(turns.len(), 1);
    assert_eq!(
        turns.first().map(|turn| turn.id.as_str()),
        Some(first.id.as_str())
    );
}

#[tokio::test]
async fn migration_keeps_scheduled_tasks_and_adds_scheduled_messages() {
    let data = ok(tempfile::tempdir(), "data");
    let proj = ok(tempfile::tempdir(), "proj");
    let db_path = data.path().join("kingscode.db");
    let opts = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(true)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5))
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal);
    let pool = ok(
        sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await,
        "open pre-0039 pool",
    );
    ok(
        sqlx::migrate!("./migrations").run_to(38, &pool).await,
        "migrate to 38",
    );
    ok(
        sqlx::query(
            "INSERT INTO projects (id, name, root_path, default_branch, created_at_ms, updated_at_ms) \
             VALUES ('p', 'Project', ?, 'main', 1, 1)",
        )
        .bind(proj.path().to_string_lossy().as_ref())
        .execute(&pool)
        .await,
        "insert project",
    );
    ok(
        sqlx::query(
            "INSERT INTO scheduled_tasks (id, project_id, title, prompt, enabled, schedule_kind, \
             schedule_json, thread_mode, model_selection_json, runtime_mode, interaction_mode, \
             created_by, creation_source, created_at_ms, updated_at_ms) \
             VALUES ('task-1', 'p', 'Nightly', 'prompt', 1, 'interval', \
             '{\"type\":\"interval\",\"everyMs\":60000}', 'new_thread', \
             '{\"agentId\":\"opencode\"}', 'full-access', 'default', 'user', 'web', 1, 1)",
        )
        .execute(&pool)
        .await,
        "insert scheduled task",
    );
    pool.close().await;

    let store = CoreStore::new(ok(CoreDb::open(data.path()).await, "open migrated db"));
    let task = ok(
        store.get_scheduled_task("task-1").await,
        "read preserved scheduled task",
    );
    assert_eq!(task.task.title, "Nightly");
    let project_id = "p".to_string();
    let message = create_message(
        &store,
        "owner",
        "after-migration",
        &project_id,
        &new_thread("reserved"),
        "works",
        50_000,
    )
    .await;
    assert_eq!(message.status, ScheduledMessageStatus::Pending);
    assert_eq!(message.revision, 1);
    assert_eq!(message.due_at_ms, Some(50_000));
}
