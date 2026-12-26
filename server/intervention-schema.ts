import type { Space } from './contracts.ts'

export function initializeInterventions(ctx: Space) {
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS intervention_events(
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
      kind TEXT NOT NULL, caseKey TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL,
      scope TEXT, owner TEXT, quote TEXT NOT NULL DEFAULT '', processed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(projectId,kind,caseKey,action)
    );
    CREATE INDEX IF NOT EXISTS intervention_recent ON intervention_events(projectId,at);
    -- A preference instruction must not be reused as a general Dream fact
    -- or issue, including after its learned value has been forgotten.
    CREATE TABLE IF NOT EXISTS intervention_turns(
      messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE
    );
    CREATE TRIGGER IF NOT EXISTS intervention_mark_turn AFTER INSERT ON intervention_events
      WHEN NEW.scope=NEW.projectId AND NEW.owner IS NOT NULL BEGIN
      INSERT OR IGNORE INTO intervention_turns SELECT id FROM messages WHERE id=NEW.owner
        AND projectId=NEW.projectId AND role='user';
    END;
    CREATE TABLE IF NOT EXISTS intervention_rules(
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
      kind TEXT NOT NULL, aspect TEXT NOT NULL, value TEXT NOT NULL, origin TEXT NOT NULL,
      universal INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL, untilAt INTEGER,
      sources TEXT NOT NULL, UNIQUE(projectId,kind,aspect)
    );
    CREATE TABLE IF NOT EXISTS intervention_resets(
      projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,kind TEXT NOT NULL,
      aspect TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(projectId,kind,aspect)
    );
    CREATE TRIGGER IF NOT EXISTS intervention_source_removed AFTER DELETE ON messages BEGIN
      DELETE FROM intervention_events WHERE scope=OLD.projectId AND owner=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS intervention_today_removed AFTER DELETE ON today_messages BEGIN
      DELETE FROM intervention_events WHERE scope='today' AND owner=CAST(OLD.id AS TEXT);
    END;
    CREATE TRIGGER IF NOT EXISTS intervention_forgotten AFTER DELETE ON intervention_events BEGIN
      DELETE FROM intervention_rules WHERE EXISTS (SELECT 1 FROM json_each(sources) WHERE value=OLD.id);
    END;
  `)
}
