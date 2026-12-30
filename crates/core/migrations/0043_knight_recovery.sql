-- Persist the admitted request in the same statement as its run.
ALTER TABLE bot_runs ADD COLUMN checkpoint TEXT;
ALTER TABLE bot_runs ADD COLUMN predecessor TEXT;
CREATE UNIQUE INDEX bot_run_successor ON bot_runs(predecessor) WHERE predecessor IS NOT NULL;
CREATE INDEX bot_run_recovery ON bot_runs(id) WHERE checkpoint IS NOT NULL;

-- Advancing an order consumes the previous checkpoint atomically.
CREATE TRIGGER bot_order_advance AFTER INSERT ON bot_runs WHEN NEW.predecessor IS NOT NULL
BEGIN
    UPDATE bot_runs SET checkpoint=NULL WHERE id=NEW.predecessor;
END;

CREATE TRIGGER bot_order_finish AFTER UPDATE OF status ON bot_runs
WHEN NEW.checkpoint IS NOT NULL AND (NEW.status IN ('failed','cancelled')
 OR (NEW.status IN ('done','quiet') AND json_array_length(NEW.checkpoint,'$.remaining')=0))
BEGIN
    UPDATE bot_runs SET checkpoint=NULL WHERE id=NEW.id;
END;
