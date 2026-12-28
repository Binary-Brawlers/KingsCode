-- Persistent Excalidraw boards owned by KingsCode (project- or thread-scoped).
-- Blobs referenced here are stored unbound (`thread_id IS NULL`) and protected from
-- unbound-blob GC and thread-attachment binding so thread deletion never destroys a board.
CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    source_kind TEXT NOT NULL DEFAULT 'scratchpad',
    scene_blob_id TEXT NOT NULL REFERENCES blobs(id),
    agent_baseline_blob_id TEXT REFERENCES blobs(id),
    preview_blob_id TEXT REFERENCES blobs(id),
    pending_spec_json TEXT,
    pending_spec_revision INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    agent_baseline_revision INTEGER NOT NULL DEFAULT 0,
    last_shared_revision INTEGER NOT NULL DEFAULT 0,
    preview_revision INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_boards_project_updated ON boards(project_id, updated_at_ms DESC);
CREATE INDEX idx_boards_thread_updated ON boards(thread_id, updated_at_ms DESC);
CREATE INDEX idx_boards_scene_blob ON boards(scene_blob_id);
CREATE INDEX idx_boards_baseline_blob ON boards(agent_baseline_blob_id);
CREATE INDEX idx_boards_preview_blob ON boards(preview_blob_id);
