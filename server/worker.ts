import { createServer } from 'node:net'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { rootDir } from './db.ts'
import { openWorkbench } from './workbench.ts'
import { enableGithubCli } from './evidence-github.ts'
import { runNextRepair } from './repair-worker.ts'
import { recoverRepairs } from './repair-state.ts'
import { recover, runNext } from './tasks.ts'
import { tick } from './evidence.ts'
import { publishDueReminders, deliverReminderPush } from './ops-reminders.ts'
import { dailyBackup } from './backup.ts'
import { publishTaskFollowups } from './followup-tasks.ts'
import { checkIntegrations } from './followup-integration.ts'
import { pollFollowupPulls } from './followup-pulls.ts'
import { reviewFollowups } from './followup-review.ts'

// The abstract socket is automatically released if the worker crashes.
const lock = createServer((socket) => socket.end())
lock.on('error', () => {
  console.error('该数据目录已启动 Worker，或不支持 Linux 抽象套接字。')
  process.exit(1)
})
lock.listen('\0mybrain-' + createHash('sha256').update(rootDir).digest('hex'), () => {
  enableGithubCli()
  const ctx = openWorkbench()
  recover(ctx)
  recoverRepairs(ctx)
  async function loop(fn: () => Promise<unknown>, delay: number, name: string) {
    for (;;) {
      try {
        await fn()
      } catch (e) {
        console.error(name, (e as Error).name)
      }
      await sleep(delay)
    }
  }
  void loop(
    async () => {
      if (!(await runNext(ctx))) await runNextRepair(ctx)
    },
    1200,
    'Codex',
  )
  void loop(async () => publishTaskFollowups(ctx), 5000, '任务跟进')
  void loop(() => checkIntegrations(ctx), 60_000, '验收后核对')
  void loop(() => pollFollowupPulls(ctx), 60_000, '关注的 PR')
  void loop(() => reviewFollowups(ctx), 5000, '跟进研判')
  void loop(async () => publishDueReminders(ctx), 5000, '单次提醒')
  void loop(() => deliverReminderPush(ctx), 5000, '单次推送')
  void loop(() => tick(ctx, Date.now()), 60000, '核查')
  void loop(() => dailyBackup(ctx, Date.now()), 3600000, '备份')
  console.log('MyBrain Worker 已启动')
})
