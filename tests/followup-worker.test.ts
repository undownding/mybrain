import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { openSpace, tx, write } from '../server/db.ts'
import { insertIssue } from '../server/memos.ts'
import { act, propose, runNext } from '../server/tasks.ts'
import { followupSnapshot } from '../server/followups.ts'

// The real scheduler has its own SQLite connection. It receives no host
// credentials, PATH entries, Codex profile or repository checkouts.
async function withWorker(home: string, check: () => Promise<void>) {
  const worker = spawn(process.execPath, [fileURLToPath(new URL('../server/worker.ts', import.meta.url))], {
    cwd: home,
    env: { MYBRAIN_HOME: home, HOME: home, CODEX_HOME: join(home, 'codex'), PATH: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  worker.stderr.on('data', (chunk) => {
    log += chunk
  })
  const closed = once(worker, 'close')
  try {
    const [message] = await Promise.race([
      once(worker.stdout, 'data', { signal: AbortSignal.timeout(8000) }),
      closed.then(() => {
        throw Error('Worker 未能启动。' + log)
      }),
    ])
    expect(String(message)).toContain('Worker 已启动')
    await check()
    expect(worker.exitCode).toBeNull()
    expect(log).not.toMatch(/任务跟进|验收后核对|跟进研判|关注的 PR/)
  } finally {
    worker.kill()
    await closed
  }
}

it('独立 Worker 在执行器等待审批时交接，重启只消费仍然有效的进展', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mb-worker-'))
  const ctx = openSpace('work', home)
  write(ctx, "INSERT INTO projects VALUES('p','书签','','','#555555',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','','/mock/demo')")
  const issueId = insertIssue(ctx, { projectId: 'p', title: '重试', status: 'todo' })
  const id = propose(ctx, issueId, 'r', '恢复后重试一次', '同步完成')
  const cards = () => followupSnapshot(ctx).followups
  try {
    await withWorker(home, async () => {
      // Claim the task in the fixture before releasing the queue lock.
      const turn = tx(ctx, () => {
        act(ctx, id, 'confirm')
        return runNext(ctx, async (request) => {
          const allowed = await request.approve('允许本次访问网络？')
          return { summary: allowed ? '同步完成' : '未完成', diff: '' }
        })
      })
      try {
        const deadline = Date.now() + 8500
        while (!cards().length && Date.now() < deadline) await delay(100)
        const [approval] = cards()
        expect(approval).toMatchObject({ runId: id, kind: 'approval' })
        act(ctx, id, 'allow', '', approval.approvalId)
        expect(cards()).toEqual([])
      } finally {
        write(ctx, 'UPDATE approvals SET decision=0 WHERE decision IS NULL')
        await turn
      }
    })
    await withWorker(home, async () => {
      expect(cards()).toMatchObject([
        { runId: id, kind: 'review', text: expect.stringContaining('同步完成') },
      ])
    })
    const previous = cards()
    await withWorker(home, async () => {
      expect(cards()).toEqual(previous)
      act(ctx, id, 'accept')
      expect(cards()).toEqual([])
    })
  } finally {
    ctx.db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 30000)
