import type { Space } from './contracts.ts'

// The run transition and its work item are committed together, even when the
// worker is currently waiting for an approval. Never treat free-form status
// messages from the agent as task transitions.
export function initializeFollowups(ctx: Space) {
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS followup_runs(
      runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
      scope TEXT,owner TEXT,eventId INTEGER NOT NULL,reason TEXT NOT NULL,dirty INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS followup_dirty ON followup_runs(dirty) WHERE dirty=1;
    CREATE INDEX IF NOT EXISTS events_by_run ON events(runId,id);
    CREATE INDEX IF NOT EXISTS runs_by_issue ON runs(issueId,updatedAt DESC);
    INSERT OR IGNORE INTO followup_runs(runId,eventId,reason,dirty)
      SELECT id,coalesce((SELECT max(e.id) FROM events e WHERE e.runId=r.id AND e.kind='status' AND e.text=r.status),0),status,1
      FROM runs r WHERE status IN ('approval','review','failed')
      AND NOT EXISTS(SELECT 1 FROM followup_runs f WHERE f.runId=r.id);

    CREATE TABLE IF NOT EXISTS followup_projects(
      projectId TEXT PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
      enabledAt INTEGER NOT NULL, generation TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS followup_muted(
      projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,subject TEXT NOT NULL,
      PRIMARY KEY(projectId,subject)
    );
    CREATE TABLE IF NOT EXISTS followup_cards(
      source TEXT PRIMARY KEY,id TEXT UNIQUE NOT NULL,projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
      subject TEXT NOT NULL,scope TEXT NOT NULL,kind TEXT NOT NULL,issueId TEXT REFERENCES issues ON DELETE CASCADE,
      runId TEXT REFERENCES runs ON DELETE CASCADE,evidenceKey TEXT NOT NULL,payload TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,createdAt INTEGER NOT NULL,
      snoozeUntil INTEGER NOT NULL DEFAULT 0,dismissed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS followup_issue ON followup_cards(issueId);
    CREATE INDEX IF NOT EXISTS followup_run ON followup_cards(runId);
    CREATE TABLE IF NOT EXISTS followup_replies(
      scope TEXT NOT NULL,owner TEXT NOT NULL,cardId TEXT NOT NULL,version TEXT NOT NULL,
      PRIMARY KEY(scope,owner)
    );
    CREATE TABLE IF NOT EXISTS followup_integrations(
      runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
      projectId TEXT NOT NULL REFERENCES followup_projects ON DELETE CASCADE,nextAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS followup_pulls(
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES followup_projects ON DELETE CASCADE,
      issueId TEXT NOT NULL REFERENCES issues ON DELETE CASCADE,repoId TEXT NOT NULL REFERENCES repos ON DELETE CASCADE,
      slug TEXT NOT NULL,number INTEGER NOT NULL,state TEXT NOT NULL DEFAULT '',updatedAt INTEGER NOT NULL DEFAULT 0,
      checkedAt INTEGER NOT NULL DEFAULT 0,nextAt INTEGER NOT NULL DEFAULT 0,errors INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL DEFAULT '',summary TEXT NOT NULL DEFAULT '',UNIQUE(issueId,repoId,number)
    );
    CREATE TABLE IF NOT EXISTS followup_checks(
      source TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES followup_projects ON DELETE CASCADE,
      repoId TEXT NOT NULL REFERENCES repos ON DELETE CASCADE,
      pullId TEXT REFERENCES followup_pulls ON DELETE CASCADE,
      progressId TEXT REFERENCES memories ON DELETE CASCADE,progressVersion INTEGER,
      createdAt INTEGER NOT NULL,nextAt INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT NOT NULL DEFAULT '',CHECK((pullId IS NULL)<>(progressId IS NULL))
    );
    CREATE INDEX IF NOT EXISTS followup_due ON followup_checks(nextAt);
    CREATE TRIGGER IF NOT EXISTS followup_repo_ambiguous AFTER INSERT ON repos WHEN NEW.slug<>'' BEGIN
      DELETE FROM followup_pulls WHERE projectId=NEW.projectId AND slug=NEW.slug COLLATE NOCASE AND repoId<>NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_repo_changed AFTER UPDATE OF slug,path,projectId ON repos
      WHEN OLD.slug<>NEW.slug OR OLD.path<>NEW.path OR OLD.projectId<>NEW.projectId BEGIN
      DELETE FROM followup_pulls WHERE repoId=OLD.id OR (projectId=NEW.projectId AND slug=NEW.slug COLLATE NOCASE);
      DELETE FROM followup_checks WHERE repoId=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_check_removed AFTER DELETE ON followup_checks BEGIN
      DELETE FROM followup_cards WHERE source=OLD.source;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_settings_changed AFTER INSERT ON config
      WHEN coalesce(json_extract(NEW.value,'$.codexSessions'),0)=0 BEGIN
      DELETE FROM followup_checks WHERE progressId IS NOT NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_source_updated AFTER UPDATE OF version ON memories
      WHEN NEW.version<>OLD.version BEGIN
      DELETE FROM followup_checks WHERE progressId=OLD.id;
      DELETE FROM followup_cards WHERE projectId=OLD.projectId
        AND EXISTS(SELECT 1 FROM json_each(payload,'$.memories') WHERE key=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS followup_accepted AFTER UPDATE OF status ON runs
      WHEN NEW.status='accepted' AND OLD.status<>'accepted' AND NEW.worktree IS NOT NULL AND NEW.diff<>''
    BEGIN
      INSERT OR IGNORE INTO followup_integrations SELECT NEW.id,projectId,NEW.updatedAt+1800000
        FROM followup_projects WHERE projectId=NEW.projectId;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_integrated AFTER UPDATE OF state ON chat_operations
      WHEN NEW.tool='commit_changes' AND NEW.state='applied' AND json_valid(NEW.result)
    BEGIN
      DELETE FROM followup_cards WHERE kind='integration' AND runId=json_extract(NEW.result,'$.runId');
      UPDATE followup_integrations SET nextAt=0 WHERE runId=json_extract(NEW.result,'$.runId');
    END;
    CREATE TRIGGER IF NOT EXISTS followup_message_deleted AFTER DELETE ON messages BEGIN
      DELETE FROM followup_replies WHERE scope=OLD.projectId AND owner=OLD.id;
      UPDATE followup_runs SET scope=NULL,owner=NULL WHERE scope=OLD.projectId AND owner=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_project_reset AFTER INSERT ON context_reset BEGIN
      UPDATE followup_cards SET revision=revision+1 WHERE scope=NEW.projectId;
      UPDATE followup_runs SET scope=NULL,owner=NULL WHERE scope=NEW.projectId;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_issue_changed AFTER UPDATE OF updatedAt ON issues BEGIN
      UPDATE followup_checks SET nextAt=0 WHERE pullId IN (SELECT id FROM followup_pulls WHERE issueId=NEW.id)
        OR source IN (SELECT source FROM followup_cards WHERE issueId=NEW.id);
      DELETE FROM followup_pulls WHERE issueId=NEW.id AND NEW.status='done';
    END;
    CREATE TRIGGER IF NOT EXISTS followup_issue_removed AFTER DELETE ON issues BEGIN
      DELETE FROM followup_muted WHERE subject='issue:'||OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS followup_memory_deleted AFTER DELETE ON memories BEGIN
      DELETE FROM followup_cards WHERE projectId=OLD.projectId
        AND EXISTS(SELECT 1 FROM json_each(payload,'$.memories') WHERE key=OLD.id);
      DELETE FROM followup_muted WHERE subject='memory:'||OLD.id;
    END;
  `)
}
