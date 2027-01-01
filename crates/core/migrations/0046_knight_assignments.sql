CREATE TABLE bot_assignments (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    acceptance_criteria TEXT,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    lead_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
    lead_run_id TEXT REFERENCES bot_runs(id) ON DELETE SET NULL,
    lead_thread_id TEXT,
    project_id TEXT,
    source_thread_id TEXT,
    source_scope_key TEXT,
    auto_resume_lead INTEGER NOT NULL DEFAULT 1,
    lead_resumed_for_seq INTEGER NOT NULL DEFAULT 0,
    final_summary TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER
);

CREATE TABLE bot_assignment_steps (
    id TEXT PRIMARY KEY,
    assignment_id TEXT NOT NULL REFERENCES bot_assignments(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    role_label TEXT,
    instructions TEXT NOT NULL,
    acceptance_criteria TEXT,
    status TEXT NOT NULL,
    delivery_state TEXT NOT NULL,
    assigned_by_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
    depends_on_step_id TEXT REFERENCES bot_assignment_steps(id) ON DELETE SET NULL,
    run_id TEXT REFERENCES bot_runs(id) ON DELETE SET NULL,
    thread_id TEXT,
    model_override_json TEXT,
    report_summary TEXT,
    error TEXT,
    notify_parent_on_complete INTEGER NOT NULL DEFAULT 0,
    parent_notified INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    started_at_ms INTEGER,
    finished_at_ms INTEGER
);

CREATE TABLE bot_assignment_artifacts (
    id TEXT PRIMARY KEY,
    assignment_id TEXT NOT NULL REFERENCES bot_assignments(id) ON DELETE CASCADE,
    step_id TEXT REFERENCES bot_assignment_steps(id) ON DELETE SET NULL,
    produced_by_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
    produced_by_run_id TEXT REFERENCES bot_runs(id) ON DELETE SET NULL,
    intended_for_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    path TEXT,
    url TEXT,
    note TEXT,
    mime_type TEXT,
    size_bytes INTEGER,
    sha256 TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_bot_assignments_recent ON bot_assignments(updated_at_ms DESC);
CREATE INDEX idx_bot_assignments_scope ON bot_assignments(source_scope_key, updated_at_ms DESC);
CREATE INDEX idx_bot_assignments_source_thread ON bot_assignments(source_thread_id, updated_at_ms DESC);
CREATE INDEX idx_bot_assignment_steps_assignment ON bot_assignment_steps(assignment_id, seq ASC);
CREATE INDEX idx_bot_assignment_steps_run ON bot_assignment_steps(run_id);
CREATE INDEX idx_bot_assignment_artifacts_assignment ON bot_assignment_artifacts(assignment_id, created_at_ms ASC);

ALTER TABLE bot_messages ADD COLUMN assignment_id TEXT;
ALTER TABLE bot_messages ADD COLUMN step_id TEXT;
ALTER TABLE bot_messages ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'delivered';
ALTER TABLE bot_messages ADD COLUMN artifact_ids_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE bot_runs ADD COLUMN assignment_id TEXT;
ALTER TABLE bot_runs ADD COLUMN assignment_step_id TEXT;
ALTER TABLE bot_runs ADD COLUMN queued_at_ms INTEGER;
CREATE INDEX IF NOT EXISTS idx_bot_runs_queued
    ON bot_runs(bot_id, status, queued_at_ms ASC, started_at_ms ASC) WHERE status = 'queued';

-- Both direct run cancellation and whole-assignment cancellation withdraw the handoff.
CREATE TRIGGER bot_queued_message_cancel AFTER UPDATE OF status ON bot_runs
WHEN OLD.status = 'queued' AND NEW.status = 'cancelled'
BEGIN
    UPDATE bot_messages SET delivery_state = 'cancelled' WHERE to_run_id = NEW.id;
END;
