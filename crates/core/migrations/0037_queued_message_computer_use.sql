-- Whether the caller who queued the message may operate the computer; the turn it starts may use
-- the computer only then. Messages queued before this column existed have no known author, so
-- they start without that access.
ALTER TABLE queued_messages ADD COLUMN can_operate_computer INTEGER NOT NULL DEFAULT 0;
