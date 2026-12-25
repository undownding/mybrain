import { z } from 'zod'
import type { OpContext, OpTool } from './ops-types.ts'
import { one } from './db.ts'
import { invalid } from './ext-policy.ts'
import { localHost, localQueue, selfRepository } from './self-deploy.ts'

export function selfScope({ ctx, scope }: OpContext) {
  if (scope === 'today') return true
  try {
    return !!one(ctx, 'SELECT 1 FROM repos WHERE projectId=? AND path=?', scope, selfRepository())
  } catch {
    return false
  }
}

function checkScope(c: OpContext) {
  if (!selfScope(c)) invalid('请在今日或绑定本机 MyBrain 源码的项目中使用。', 403)
}

export const selfDeployTools: OpTool[] = [
  {
    name: 'rebuild_and_deploy_self',
    description: '提议构建并部署本机 MyBrain 当前干净提交。每次必须由用户点击确认，排队后另查结果。',
    schema: z.strictObject({}),
    async prepare(c) {
      checkScope(c)
      const target = await localHost.inspect()
      return {
        title: '部署本机 MyBrain · ' + target.revision.slice(0, 12),
        detail: [
          '目标提交 ' + target.revision,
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
    description: '按任务 ID 查询本机 MyBrain 部署进度、健康检查和回退结果，省略 ID 查询最近一次。',
    schema: z.strictObject({ id: z.string().uuid().optional() }),
    prepare(c, { id }) {
      checkScope(c)
      const queue = localQueue()
      try {
        return { data: queue.status(id) }
      } finally {
        queue.close()
      }
    },
  },
]
