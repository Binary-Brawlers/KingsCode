-- Partial index covering thread-state events (non-content kinds or `turn_id IS NULL`) so
-- bounded `subscribe_thread_window` queries read state rows directly without scanning a
-- thread's full turn-content history.
--
-- The `WHERE` predicate must match `TURN_CONTENT_EVENT_KINDS_SQL` in `crates/core/src/store.rs`
-- so SQLite's partial-index matcher selects `idx_thread_events_thread_state`.
CREATE INDEX IF NOT EXISTS idx_thread_events_thread_state
    ON thread_events(thread_id, seq)
    WHERE turn_id IS NULL OR kind NOT IN (
        'turn_started', 'user_message', 'message_completed',
        'thinking_completed', 'tool_call_started', 'tool_call_updated', 'tool_call_finished',
        'permission_requested', 'permission_resolved', 'user_input_requested', 'user_input_resolved',
        'plan_updated', 'proposed_plan', 'context_usage', 'turn_completed', 'turn_interrupted',
        'turn_failed', 'provider_retry_updated', 'checkpoint_captured', 'agent_handed_off'
    );
