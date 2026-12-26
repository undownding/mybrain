import { z } from 'zod'
import type { ChatOperation } from './contracts.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import { all } from './db.ts'
import { invalid } from './ext-policy.ts'
import { localHost, localQueue, selfRepository, webRelease } from './self-deploy.ts'
import { repoTarget, repoChanges } from './repo-target.ts'

function bindings(c: OpContext) {
  const scope = c.replyProjectId ?? c.scope
  try {
    return all<{ id: string }>(
      c.ctx,
      "SELECT id FROM repos WHERE path=? AND (?='today' OR projectId=?) LIMIT 2",
      selfRepository(),
      scope,
      scope,
    )
  } catch {
    return []
  }
}

export function selfScope(c: OpContext) {
  return (c.scope === 'today' && !c.replyProjectId) || bindings(c).length > 0
}

async function sourceInfo(c: OpContext) {
  const repos = bindings(c)
  if (repos.length !== 1) return null
  const repoId = repos[0].id
  try {
    const { root, branch, revision } = await repoTarget(c, { repoId })
    return { repoId, branch, revision, dirty: (await repoChanges(root)).length > 0 }
  } catch {
    return { repoId, error: '无法核对源码状态。' }
  }
}

function checkScope(c: OpContext) {
  if (!selfScope(c)) invalid('请在今日或绑定本机 MyBrain 源码的项目中使用。', 403)
}

function deploymentStatus(c: OpContext, id?: string) {
  checkScope(c)
  const queue = localQueue()
  try {
    const job = queue.status(id)
    const release = webRelease()
    const live = release ? queue.status(release) : undefined
    const webRevision =
      live && 'revision' in live && typeof live.revision === 'string' ? live.revision : null
    return { job, webRevision }
  } finally {
    queue.close()
  }
}

// Reconnect by the queue receipt, never by "latest" or by a client-supplied job ID.
export function deploymentReceipt(c: OpContext, result: string): ChatOperation['deployment'] {
  let receipt
  try {
    receipt = JSON.parse(result)
  } catch {
    return
  }
  if (!z.string().uuid().safeParse(receipt?.id).success || typeof receipt.revision !== 'string') return
  const { id, revision } = receipt
  try {
    const { job, webRevision } = deploymentStatus(c, id)
    if (
      'id' in job &&
      job.id === id &&
      'revision' in job &&
      job.revision === revision &&
      'phase' in job &&
      typeof job.phase === 'string' &&
      'finished' in job
    )
      return { phase: job.phase, revision, webRevision, finished: job.finished === true }
  } catch {
    // A restart or rollback can temporarily make the queue unreadable.
  }
  return {
    phase: '无法核对部署结果，请稍后刷新，勿重复部署。',
    revision,
    webRevision: null,
    finished: false,
  }
}

export const selfDeployTools: OpTool[] = [
  {
    name: 'rebuild_and_deploy_self',
    description:
      '只部署本机 MyBrain 源码的当前干净提交。先核对目标改动已提交，验收任务不会自动合并。每次单独点击确认，排队后另查结果。',
    schema: z.strictObject({}),
    async prepare(c) {
      checkScope(c)
      const target = await localHost.inspect()
      return {
        title: '部署本机 MyBrain · ' + target.revision.slice(0, 12),
        detail: [
          '源码分支 ' + (target.branch || '分离 HEAD'),
          '目标提交 ' + target.revision,
          '只打包此提交，未整合的 Codex 工作树改动不会上线。',
          '当前发布目录 ' + target.previous,
          '将以服务账户运行该提交的依赖安装和构建。请确认代码可信、任务空闲且已有备份。',
          '构建成功后切换版本，重启 mybrain-pm2.service（Web 和 Worker），预计断开数十秒，运行中的任务可能中断。',
          '健康检查失败将切回旧版本并再次重启。不会回退数据库。',
        ].join('\n'),
        payload: target,
      }
    },
    async apply(c, target) {
      checkScope(c)
      const queue = localQueue()
      try {
        return await queue.submit(target)
      } finally {
        queue.close()
      }
    },
  },
  {
    name: 'get_self_deployment',
    description:
      '查询本机 MyBrain 部署进度和回退结果，省略 ID 查询最近一次。比较 source（唯一绑定的源码分支、提交和工作区状态）与 webRevision（当前 Web 发布提交），未知时为空。健康检查不验证功能。',
    schema: z.strictObject({ id: z.string().uuid().optional() }),
    async prepare(c, { id }) {
      const { job, webRevision } = deploymentStatus(c, id)
      return { data: { ...job, webRevision, source: await sourceInfo(c) } }
    },
  },
]
