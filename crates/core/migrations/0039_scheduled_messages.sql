-- Send Later: durable scheduled messages and one row per delivery attempt.

CREATE TABLE IF NOT EXISTS scheduled_messages (
    id                TEXT PRIMARY KEY,
    client_request_id TEXT NOT NULL,
    creator           TEXT NOT NULL,
    -- Who last approved what it says and when it goes out; nothing is sent for them unasked once
    -- their access is revoked.
    authorized_by     TEXT NOT NULL,
    -- Hash of what the create request asked for, which later edits leave alone: the same request
    -- again returns this message, and other content under its ID is refused.
    request_hash      TEXT NOT NULL,
    project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- A plain indexed ID, not a foreign key: a new thread's ID is reserved before the thread
    -- exists, and deleting the thread must keep the message with its failure reason.
    thread_id         TEXT,
    destination_json  TEXT NOT NULL,
    trigger_type      TEXT NOT NULL,
    trigger_json      TEXT NOT NULL,
    -- The turn a usage-reset or after-turn trigger refers to.
    source_thread_id  TEXT,
    source_turn_id    TEXT,
    submission_json   TEXT NOT NULL,
    status            TEXT NOT NULL,
    revision          INTEGER NOT NULL DEFAULT 1,
    -- When it is sent; NULL while it waits for another turn to finish.
    due_at_ms         INTEGER,
    -- How often a usage-reset message was put off because the limit still applied.
    postponements     INTEGER NOT NULL DEFAULT 0,
    latest_delivery_id TEXT,
    error_code        TEXT,
    error_message     TEXT,
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL,
    UNIQUE (creator, client_request_id)
);

CREATE INDEX IF NOT EXISTS idx_scheduled_messages_thread
    ON scheduled_messages(thread_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_messages_due
    ON scheduled_messages(status, due_at_ms);
CREATE INDEX IF NOT EXISTS idx_scheduled_messages_project
    ON scheduled_messages(project_id);

CREATE INDEX IF NOT EXISTS idx_scheduled_messages_source
    ON scheduled_messages(source_thread_id) WHERE source_thread_id IS NOT NULL;

-- Uploads an unsent message refers to. Blob cleanup keeps them until it is sent or given up.
CREATE TABLE IF NOT EXISTS scheduled_message_blobs (
    scheduled_message_id TEXT NOT NULL REFERENCES scheduled_messages(id) ON DELETE CASCADE,
    blob_id              TEXT NOT NULL,
    PRIMARY KEY (scheduled_message_id, blob_id)
);
CREATE INDEX IF NOT EXISTS idx_scheduled_message_blobs_blob
    ON scheduled_message_blobs(blob_id);

CREATE TABLE IF NOT EXISTS scheduled_message_deliveries (
    id                   TEXT PRIMARY KEY,
    scheduled_message_id TEXT NOT NULL REFERENCES scheduled_messages(id) ON DELETE CASCADE,
    attempt              INTEGER NOT NULL,
    cause                TEXT NOT NULL,
    due_at_ms            INTEGER,
    claimed_at_ms        INTEGER NOT NULL,
    -- Set in the transaction that stores the turn or queue row, and kept when that row goes:
    -- NULL means it was never sent.
    admitted_at_ms       INTEGER,
    started_at_ms        INTEGER,
    finished_at_ms       INTEGER,
    thread_id            TEXT,
    turn_id              TEXT,
    queued_message_id    TEXT,
    error_code           TEXT,
    error_message        TEXT,
    UNIQUE (scheduled_message_id, attempt)
);

ALTER TABLE turns ADD COLUMN scheduled_delivery_id TEXT;
ALTER TABLE queued_messages ADD COLUMN scheduled_delivery_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_scheduled_delivery_id
    ON turns(scheduled_delivery_id) WHERE scheduled_delivery_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_queued_messages_scheduled_delivery_id
    ON queued_messages(scheduled_delivery_id) WHERE scheduled_delivery_id IS NOT NULL;
