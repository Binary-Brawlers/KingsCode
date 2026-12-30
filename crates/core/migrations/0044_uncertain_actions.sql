-- An action outside KingsCode that was cut off before its result came back. It may have worked,
-- so nothing repeats it until the owner decides. The row outlives any number of restarts.
CREATE TABLE uncertain_actions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES bot_runs(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    call_id TEXT NOT NULL,
    tool_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    input_json TEXT NOT NULL,
    -- found | asked | confirmed | declined | retry | retried
    status TEXT NOT NULL DEFAULT 'found',
    item_id TEXT,
    created_at_ms INTEGER NOT NULL,
    resolved_at_ms INTEGER,
    UNIQUE (thread_id, call_id)
);
CREATE INDEX uncertain_actions_run ON uncertain_actions(run_id);
CREATE INDEX uncertain_actions_item ON uncertain_actions(item_id) WHERE item_id IS NOT NULL;
