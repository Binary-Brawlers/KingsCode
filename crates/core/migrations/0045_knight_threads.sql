-- `relationship_to_parent` says where a knight's chat shows: 'knight' in the thread it was asked
-- from (`parent_thread_id`), 'bot_page' on the knight's own page, and NULL in its project's list.
-- A run keeps the user's words and the whole report, so the thread it was asked from shows both.
ALTER TABLE bot_runs ADD COLUMN asked TEXT;
ALTER TABLE bot_runs ADD COLUMN report TEXT;
CREATE INDEX knight_threads_by_parent ON threads(parent_thread_id)
    WHERE relationship_to_parent = 'knight';

-- Chats from before were all kept in the Scratch project. Their first message still names the
-- thread and the project folder they were asked from.
CREATE TEMP TABLE knight_first_message AS
SELECT t.id AS thread_id, json_extract(e.payload_json, '$.text') AS body
FROM threads t
JOIN thread_events e ON e.thread_id = t.id
WHERE t.bot_id IS NOT NULL AND t.parent_thread_id IS NULL AND e.kind = 'user_message'
  AND e.seq = (SELECT MIN(seq) FROM thread_events
               WHERE thread_id = t.id AND kind = 'user_message');

-- A home chat holds many runs, so each run gets the first request and the last reply written while
-- it ran. Runs that overlap in one chat cannot be told apart and stay without either.
CREATE TEMP TABLE knight_run_message AS
SELECT r.id AS run_id, json_extract(e.payload_json, '$.text') AS body
FROM bot_runs r
JOIN knight_first_message f ON f.thread_id = r.thread_id
JOIN thread_events e ON e.thread_id = r.thread_id AND e.kind = 'user_message'
WHERE e.seq = (SELECT MIN(seq) FROM thread_events
               WHERE thread_id = r.thread_id AND kind = 'user_message'
                 AND created_at_ms >= r.started_at_ms
                 AND created_at_ms <= COALESCE(r.finished_at_ms, created_at_ms))
  AND NOT EXISTS (SELECT 1 FROM bot_runs o
                  WHERE o.thread_id = r.thread_id AND o.id <> r.id
                    AND (r.finished_at_ms IS NULL OR o.started_at_ms < r.finished_at_ms)
                    AND (o.finished_at_ms IS NULL OR o.finished_at_ms > r.started_at_ms));

UPDATE bot_runs SET
    asked = (SELECT trim(CASE
        WHEN instr(m.body, 'Original brief' || char(10)) > 0
            THEN substr(m.body, instr(m.body, 'Original brief' || char(10)) + 15,
                        instr(m.body, char(10) || '<kingscode-event>')
                        - instr(m.body, 'Original brief' || char(10)) - 15)
        ELSE substr(m.body, 1, instr(m.body, char(10) || '<kingscode-event>') - 1)
        END, char(10) || char(13) || ' ')
        FROM knight_run_message m WHERE m.run_id = bot_runs.id),
    report = CASE WHEN status = 'done' THEN
        (SELECT substr(json_extract(e.payload_json, '$.text'), 1, 40000)
         FROM thread_events e WHERE e.thread_id = bot_runs.thread_id
           AND e.kind = 'message_completed' AND e.created_at_ms >= bot_runs.started_at_ms
           AND e.created_at_ms <= bot_runs.finished_at_ms ORDER BY e.seq DESC LIMIT 1) END
WHERE id IN (SELECT run_id FROM knight_run_message
             WHERE instr(body, char(10) || '<kingscode-event>' || char(10) || 'source: manual') > 0);

UPDATE threads SET relationship_to_parent = 'bot_page'
WHERE bot_id IS NOT NULL AND relationship_to_parent IS NULL;

UPDATE threads SET relationship_to_parent = NULL, project_id = (
    SELECT p.id FROM projects p JOIN knight_first_message m ON m.thread_id = threads.id
    WHERE instr(m.body, char(10) || 'workspace: ' || p.root_path || char(10)) > 0 LIMIT 1)
WHERE EXISTS (
    SELECT 1 FROM projects p JOIN knight_first_message m ON m.thread_id = threads.id
    WHERE instr(m.body, char(10) || 'workspace: ' || p.root_path || char(10)) > 0);

UPDATE threads SET
    relationship_to_parent = 'knight',
    parent_thread_id = (
        SELECT s.id FROM threads s JOIN knight_first_message m ON m.thread_id = threads.id
        WHERE s.id = substr(m.body, instr(m.body, char(10) || 'source_thread: ') + 16, 36))
WHERE EXISTS (
    SELECT 1 FROM threads s JOIN knight_first_message m ON m.thread_id = threads.id
    WHERE instr(m.body, char(10) || 'source_thread: ') > 0 AND s.id <> threads.id
      AND s.id = substr(m.body, instr(m.body, char(10) || 'source_thread: ') + 16, 36));

-- A home chat that moved belongs to that project now. The knight's next run opens a new one.
UPDATE bots SET home_thread_id = NULL WHERE home_thread_id IN (
    SELECT id FROM threads
    WHERE relationship_to_parent IS NULL OR relationship_to_parent = 'knight');

UPDATE bot_runs SET asked = trim(substr(asked, 1,
        instr(asked, char(10) || 'Work in mention order. Complete only') - 1), char(10) || ' ')
WHERE instr(asked, char(10) || 'Work in mention order. Complete only') > 0;

DROP TABLE knight_run_message;
DROP TABLE knight_first_message;
