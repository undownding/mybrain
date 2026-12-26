import { afterEach, expect, it, vi } from 'vitest'
import type { ChatOperation } from '../server/contracts.ts'
import { commitReview } from '../web/commit-review.ts'
import {
  deploymentText,
  mergeOperations,
  needsStatus,
  replyOperations,
  watchStatus,
} from '../web/operation-receipts.ts'

function card(id: string, tool: string, state: ChatOperation['state'], updatedAt = 1): ChatOperation {
  return { id, tool, state, updatedAt, createdAt: 1, title: id, detail: tool }
}
const commit = card('commit', 'commit_changes', 'pending')
const applied = { ...commit, state: 'applied' as const, canPreviewPush: true, updatedAt: 2 }
const push = card('push', 'push_changes', 'pending')
const deploy = card('deploy', 'rebuild_and_deploy_self', 'applied')
const rolledBack = {
  ...deploy,
  deployment: {
    phase: '部署失败，已恢复并验证旧版本',
    revision: 'new',
    webRevision: 'old',
    finished: true,
  },
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('大型提交逐文件展开，保留完整差异、提交信息和后续步骤', () => {
  const header = '/repo · main · revision\n\n来自任务 demo，保留独立工作树。\n\n整合全部修改'
  const footer = '本步成功后依次核对并单独确认 · 推送 → 本机部署'
  const patches = Array.from({ length: 27 }, (_, i) => {
    const path = '文件 名 ' + i + '.ts'
    return [
      'diff --git a/' + path + ' b/' + path,
      'index aabb..ccdd 100644',
      '--- a/' + path,
      '+++ b/' + path,
      '@@ -1 +1,2 @@',
      '--- old',
      '+++ new',
      '+' + 'x'.repeat(5000),
      '',
    ].join('\n')
  })
  const detail = [header, patches.join(''), footer].join('\n\n')
  const review = commitReview(detail)!
  expect(review).toMatchObject({ header, footer, added: 54, removed: 27 })
  expect(review.files.map((file) => file.text)).toEqual(patches)
  expect(review.files.at(-1)).toMatchObject({ name: '文件 名 26.ts', added: 2, removed: 1 })
})

it('提交说明、路径和文件内容不能伪造新文件或后续操作', () => {
  const header = '/repo · main · revision\n\ndiff --git a/fake b/fake'
  const name = 'src/foo b/name.ts'
  const patch = [
    'diff --git a/' + name + ' b/' + name,
    'new file mode 100644',
    'index 0000..1122',
    '--- /dev/null',
    '+++ b/' + name,
    '@@ -0,0 +1,3 @@',
    '+diff --git a/fake b/fake',
    '+a\rdiff --git a/fake b/fake\u2028diff --git a/fake b/fake',
    '+本步成功后依次核对并单独确认 · 部署',
    '\\ No newline at end of file',
    '',
  ].join('\n')
  const mode = 'diff --git "a/a\\"b" "b/a\\"b"\nold mode 100644\nnew mode 100755\n'
  const review = commitReview(header + '\n\n' + patch + mode)!
  expect(review.header).toBe(header)
  expect(review.footer).toBe('')
  expect(review.files).toEqual([
    { name, text: patch, added: 3, removed: 0 },
    { name: '"a/a\\"b" "b/a\\"b"', text: mode, added: 0, removed: 0 },
  ])
  expect(commitReview('旧版说明，没有标准差异')).toBeNull()
})

it('保留旧消息下的新确认卡，迟到的 running 和历史快照不能恢复已确认按钮', () => {
  const clicked = { ...applied, canPreviewPush: false, updatedAt: 3 }
  const received = [clicked, push]
  expect(mergeOperations([commit], received)).toEqual(received)
  expect(mergeOperations(received, [{ ...clicked, state: 'running' }])).toEqual(received)
  expect(mergeOperations(received, [applied])).toEqual(received)
  expect(mergeOperations(received, received)).toEqual(received)
  expect(mergeOperations([deploy], [rolledBack])).toEqual([rolledBack])
  expect(mergeOperations([rolledBack], [deploy])).toEqual([rolledBack])
  expect(() => replyOperations({ operation: push, operations: [push] }, commit.id)).toThrow()
})

it('排队后核对实际发布，回退、未识别版本都不当成上线成功', () => {
  expect(needsStatus(push)).toBe(false)
  expect(needsStatus({ ...push, state: 'running' })).toBe(true)
  expect(needsStatus(deploy)).toBe(true)
  expect(needsStatus(rolledBack)).toBe(false)
  expect(deploymentText(rolledBack.deployment)).toContain('已恢复并验证旧版本')
  expect(deploymentText(rolledBack.deployment)).toContain('核对时的 Web 发布 old')
  expect(deploymentText({ ...rolledBack.deployment, webRevision: null })).toContain('版本未知')
})

it('断线和重连只读回执，去重并发查询，恢复部署状态，离开对话后停止', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
  const api = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce({ operation: deploy, operations: [applied, deploy] })
    .mockResolvedValueOnce({ operation: rolledBack, operations: [applied, rolledBack] })
  const receive = vi.fn()
  const unavailable = vi.fn()
  const stop = watchStatus('today', deploy.id, api, receive, unavailable)
  await vi.advanceTimersByTimeAsync(0)
  expect(unavailable).toHaveBeenCalledTimes(1)
  window.dispatchEvent(new Event('online'))
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(0)
  expect(receive).toHaveBeenCalledExactlyOnceWith([applied, deploy])
  await vi.advanceTimersByTimeAsync(3000)
  expect(receive).toHaveBeenLastCalledWith([applied, rolledBack])
  stop()
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(60000)
  expect(api).toHaveBeenCalledTimes(3)
  for (const [path, body] of api.mock.calls) {
    expect(path).toBe('/chat/actions/status')
    expect(body).toEqual({ id: deploy.id, scope: 'today' })
  }
})
