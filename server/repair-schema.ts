import type { Space } from './contracts.ts'

// Separate lifecycle: a failed observation must never block a human's issue,
// synthesize a board item or route through the ordinary detached-tree runner.
export function initializeRepairs(ctx: Space) {
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS repair_policies(
      repoId TEXT PRIMARY KEY REFERENCES repos ON DELETE CASCADE,
      projectId TEXT NOT NULL REFERENCES followup_projects ON DELETE CASCADE,
      mode TEXT NOT NULL, branch TEXT NOT NULL, recipe TEXT NOT NULL, commands TEXT NOT NULL,
      download INTEGER NOT NULL,generation TEXT NOT NULL,enabledAt INTEGER NOT NULL,checkout TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS repair_merges(
      watchId TEXT PRIMARY KEY REFERENCES followup_pulls ON DELETE CASCADE,
      sha TEXT NOT NULL,at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS repairs(
      id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,repoId TEXT NOT NULL,
      issueId TEXT REFERENCES issues ON DELETE SET NULL,scope TEXT NOT NULL,owner TEXT NOT NULL,
      generation TEXT NOT NULL,evidenceKey TEXT NOT NULL,sourceVersion TEXT NOT NULL,mergeSha TEXT NOT NULL,
      title TEXT NOT NULL,goal TEXT NOT NULL,status TEXT NOT NULL,stage TEXT NOT NULL,summary TEXT NOT NULL,
      branch TEXT NOT NULL,baseRef TEXT NOT NULL,baseSha TEXT NOT NULL DEFAULT '',tip TEXT NOT NULL DEFAULT '',
      worktree TEXT,threadId TEXT,diff TEXT NOT NULL DEFAULT '',testTree TEXT NOT NULL DEFAULT '',
      approval TEXT,events TEXT NOT NULL DEFAULT '[]',receipts TEXT NOT NULL DEFAULT '[]',
      createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 1,
      startedAt INTEGER,day TEXT,followup TEXT NOT NULL DEFAULT '',treeState TEXT NOT NULL DEFAULT '',
      UNIQUE(repoId,evidenceKey)
    );
    CREATE INDEX IF NOT EXISTS repair_queue ON repairs(status,createdAt);
    CREATE INDEX IF NOT EXISTS repair_budget ON repairs(day,repoId);
    CREATE INDEX IF NOT EXISTS repair_issue ON repairs(issueId);
    CREATE TRIGGER IF NOT EXISTS repair_retire_card AFTER UPDATE OF status ON repairs BEGIN
      DELETE FROM followup_cards WHERE source='repair:'||NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS repair_revoke BEFORE DELETE ON repair_policies BEGIN
      UPDATE repairs SET status='stopped',approval=NULL,revision=revision+1,updatedAt=unixepoch('subsec')*1000,
        stage='已停止',summary='仓库授权已关闭或更改，已停止本次尝试。'
        WHERE repoId=OLD.repoId AND status IN ('queued','running','approval');
    END;
    CREATE TRIGGER IF NOT EXISTS repair_repo_changed AFTER UPDATE OF path,slug,projectId ON repos
      WHEN OLD.slug<>NEW.slug OR OLD.path<>NEW.path OR OLD.projectId<>NEW.projectId BEGIN
      DELETE FROM repair_policies WHERE repoId=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS repair_message_removed AFTER DELETE ON messages BEGIN
      UPDATE repairs SET status='stopped',approval=NULL,revision=revision+1,stage='已停止',summary='来源已删除。'
       WHERE scope=OLD.projectId AND owner=OLD.id AND status IN ('queued','running','approval');
    END;
  `)
}
