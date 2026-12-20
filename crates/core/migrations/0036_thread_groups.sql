-- Sidebar thread group membership stored directly on each thread so threads across
-- projects and linked peer environments form one group whenever they share `group_id`.
ALTER TABLE threads ADD COLUMN group_id TEXT;
ALTER TABLE threads ADD COLUMN group_name TEXT;
ALTER TABLE threads ADD COLUMN group_icon_json TEXT;

CREATE INDEX IF NOT EXISTS idx_threads_group_id
    ON threads (group_id)
    WHERE group_id IS NOT NULL;
