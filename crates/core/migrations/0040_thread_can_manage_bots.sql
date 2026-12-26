-- Set by the user on a thread whose agent may create and manage bots. Off for every other
-- thread, and never copied to a fork.
ALTER TABLE threads ADD COLUMN can_manage_bots INTEGER NOT NULL DEFAULT 0;
