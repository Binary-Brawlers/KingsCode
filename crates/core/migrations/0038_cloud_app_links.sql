-- Which KingsCode Cloud app a project folder deployed to, so the next deployment updates that app
-- instead of creating another. `directory` is relative to the project root, `.` for the root.
CREATE TABLE cloud_app_links (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    directory TEXT NOT NULL,
    app_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, directory)
);
