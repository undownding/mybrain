import { basename } from 'node:path'
import { invalid } from './ext-policy.ts'
import { commitChanges } from './ops-commit.ts'
import { verifyWritten } from './ops-files.ts'
import { unchanged, version } from './ops-guard.ts'
import { pushChanges } from './ops-push.ts'
import { selfDeployTools } from './ops-self-deploy.ts'
import type { OpContext, OpPlan } from './ops-types.ts'
import { repoChanges, repoTarget } from './repo-target.ts'
import { selfRepository } from './self-deploy.ts'
import { commit, deploy, push, stepNames, type Step } from './release-intent.ts'

export type Proposal = Exclude<OpPlan, { data: unknown }>
type Target = Awaited<ReturnType<typeof repoTarget>>
export type Anchor = { repoId: string; branch: string; revision: string; binding: string }
type Receipt = Anchor & {
  paths?: string[]
  contentsDigest?: string
  message: string
  offerPush?: boolean
}

export function releasePlan(plan: Proposal, remaining: Step[]) {
  const detail = remaining.length
    ? plan.detail + '\n\n本步成功后依次核对并单独确认 · ' + remaining.map((s) => stepNames[s]).join(' → ')
    : plan.detail
  return { ...plan, detail, payload: { ...(plan.payload as object), remaining } }
}

// Derive the next target only from the approved checkout and actual receipt.
// Store a digest, never a repository path or configuration in model context.
export function releaseResult(
  name: string,
  { target, remaining }: { target: Target; remaining: Step[] },
  result: unknown,
): Receipt {
  const receipt = result as Receipt
  if (name === 'run_action')
    return {
      ...receipt,
      repoId: target.repo.id,
      branch: target.branch,
      revision: target.revision,
      binding: version(target),
    }
  return {
    ...receipt,
    binding: version({ ...target, revision: receipt.revision }),
    ...(name === commit && !remaining.includes(push) && { offerPush: true }),
  }
}

export async function verifySource(c: OpContext, expected: Anchor, self = false) {
  const target = await repoTarget(c, { repoId: expected.repoId })
  unchanged(target, expected.binding)
  if (self && (target.root !== selfRepository() || (await repoChanges(target.root)).length))
    invalid('目标不是干净的本机 MyBrain 源码。请核对绑定、分支及未提交的修改。')
  return target
}

export async function nextPreview(
  c: OpContext,
  [step, ...rest]: Step[],
  receipt: Receipt,
  integration?: { runId: string; paths: string[]; message: string },
) {
  const { repoId, branch, revision, binding } = receipt
  const expected = { repoId, branch, revision, binding }
  await verifySource(c, expected, step === deploy)
  if (step === commit) {
    if (integration) {
      const plan = await commitChanges.prepare(c, { ...integration, repoId })
      if ('data' in plan) invalid('未生成整合预览，请检查验收记录。')
      unchanged((plan.payload as { target: Target }).target, binding)
      return { tool: step, plan: releasePlan(plan, rest) }
    }
    const { paths, contentsDigest } = receipt
    if (!paths?.length || !contentsDigest) invalid('无法核对写入回执，请重新查询。')
    const message =
      '更新 ' +
      Array.from(basename(paths[0])).slice(0, 80).join('') +
      (paths.length > 1 ? ' 等 ' + paths.length + ' 个文件' : '')
    const args = commitChanges.schema.parse({ repoId, paths, message })
    const plan = await commitChanges.prepare(c, args)
    if ('data' in plan) invalid('未生成提交预览，请检查工作区。')
    if ((plan.payload as { contentsDigest: string }).contentsDigest !== contentsDigest)
      invalid('提交内容与写入回执不符，请重新核对工作区。')
    await verifyWritten(c, { repoId, paths, contentsDigest })
    return { tool: step, plan: releasePlan(plan, rest) }
  }
  if (step === push) {
    const plan = await pushChanges.prepare(c, { repoId })
    if ('data' in plan) invalid('远端已与本地一致，无需推送。请核对远端状态及所需后续操作。')
    unchanged((plan.payload as { target: Target }).target, binding)
    return { tool: step, plan: releasePlan(plan, rest) }
  }
  if (step !== deploy || rest.length) invalid('操作顺序无效，请重新核对。')
  const plan = await selfDeployTools.find((tool) => tool.name === deploy)!.prepare(c, {})
  if ('data' in plan) invalid('未生成部署预览，请核对本机部署配置。')
  const inspected = plan.payload as { branch?: string; revision: string }
  if (inspected.revision !== revision || inspected.branch !== branch)
    invalid('本机源码与上一步回执的分支或提交不符。请重新核对。')
  return { tool: step, plan: { ...plan, payload: { expected, inspected } } }
}
