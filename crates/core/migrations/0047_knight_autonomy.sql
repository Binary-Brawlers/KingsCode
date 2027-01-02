ALTER TABLE bot_assignments ADD COLUMN model_overrides_json TEXT;

ALTER TABLE bot_assignment_steps ADD COLUMN depends_on_step_ids_json TEXT;
ALTER TABLE bot_assignment_steps ADD COLUMN use_worktree INTEGER NOT NULL DEFAULT 0;

ALTER TABLE bot_items ADD COLUMN assignment_id TEXT REFERENCES bot_assignments(id) ON DELETE SET NULL;
ALTER TABLE bot_items ADD COLUMN assignment_step_id TEXT REFERENCES bot_assignment_steps(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_bot_items_assignment_step
    ON bot_items(assignment_step_id, status)
    WHERE assignment_step_id IS NOT NULL;
