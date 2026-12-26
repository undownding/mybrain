import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { bindOperations, chatTools, decide } from '../server/chat-tools.ts'
import { openSpace, write } from '../server/db.ts'
import { localHost, localQueue, selfRepository, webRelease } from '../server/self-deploy.ts'

vi.mock('../server/self-deploy.ts', () => ({
  localHost: { inspect: vi.fn() },
  selfRepository: vi.fn(() => '/example/mybrain'),
  webRelease: vi.fn(),
  localQueue: vi.fn(),
}))

it('限制部署与查询的项目范围，点击确认时重新核对仓库绑定', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mybrain-scope-'))
  const ctx = openSpace('work', root)
  const scope = 'project'
  const name = 'rebuild_and_deploy_self'
  try {
    write(ctx, "INSERT INTO projects VALUES(?,'项目','','','',1,1)", scope)
    write(
      ctx,
      "INSERT INTO messages(id,projectId,role,text,createdAt) VALUES('m',?,'user','部署',1)",
      scope,
    )
    const chat = () => chatTools(ctx, scope, 'm', '部署', () => true)
    expect(chat().definitions.map((t) => t.name)).not.toContain(name)
    for (const tool of [name, 'get_self_deployment'])
      expect(await chat().invoke(tool, {})).toMatchObject({ error: expect.stringContaining('绑定') })
    write(ctx, "INSERT INTO repos VALUES('r',?,'','/example/mybrain')", scope)
    vi.mocked(localHost.inspect).mockResolvedValue({
      revision: 'a'.repeat(40),
      previous: 'initial',
      fingerprint: 'test',
    })
    expect(chat().definitions.map((t) => t.name)).toContain(name)
    expect(await chat().invoke(name, {})).toMatchObject({ state: 'pending' })
    const [card] = bindOperations(ctx, scope, 'm', 'reply')
    write(ctx, "DELETE FROM repos WHERE id='r'")
    expect(await decide(ctx, { id: card.id, scope, decision: 'confirm' })).toMatchObject({
      operation: { state: 'failed' },
    })
    expect(localQueue).not.toHaveBeenCalled()
  } finally {
    ctx.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('白龙只接受空参数并生成确认卡，拒绝和重复点击不会提交任务', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mybrain-deploy-'))
  const ctx = openSpace('work', root)
  const target = { revision: 'f'.repeat(40), previous: 'initial', fingerprint: 'internal', branch: 'main' }
  const submit = vi.fn().mockResolvedValue({ id: 'queued' })
  vi.mocked(localHost.inspect).mockResolvedValue(target)
  vi.mocked(localQueue).mockReturnValue({ submit, close: vi.fn(), status: vi.fn(), run: vi.fn() })
  const name = 'rebuild_and_deploy_self'
  const scope = 'today'
  async function propose() {
    const user = Number(
      write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user','部署',?)", Date.now())
        .lastInsertRowid,
    )
    const session = chatTools(ctx, scope, user, '部署', () => true)
    expect(session.definitions.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([name, 'get_self_deployment']),
    )
    for (const key of ['command', 'path', 'remote', 'revision', 'confirm'])
      expect(await session.invoke(name, { [key]: 'x' })).toMatchObject({ error: '参数无效' })
    expect(await session.invoke(name, {})).toMatchObject({ state: 'pending' })
    const reply = Number(
      write(
        ctx,
        "INSERT INTO today_messages(role,text,createdAt,replyTo) VALUES('assistant','确认',?,?)",
        Date.now(),
        user,
      ).lastInsertRowid,
    )
    const [card] = bindOperations(ctx, scope, user, reply)
    expect(card.detail).toContain(target.revision)
    expect(card.detail).toContain('源码分支 main')
    expect(card.detail).toContain('未整合')
    expect(card.detail).toContain('重启')
    return (decision: string) => decide(ctx, { id: card.id, scope, decision })
  }
  try {
    const cancelled = await propose()
    await cancelled('reject')
    await cancelled('confirm')
    const approve = await propose()
    expect(localQueue).not.toHaveBeenCalled()
    await approve('confirm')
    await approve('confirm')
    expect(submit).toHaveBeenCalledExactlyOnceWith(target)
  } finally {
    ctx.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('回退后区分最新部署任务和实际提供 Web 的版本，初始发布不推测提交', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mybrain-current-'))
  const ctx = openSpace('work', root)
  try {
    const user = Number(
      write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user','部署情况',1)")
        .lastInsertRowid,
    )
    const { invoke } = chatTools(ctx, 'today', user, '部署情况', () => true)
    const status = vi.fn((id?: string) => ({
      id: id ?? 'new',
      revision: id ? 'a'.repeat(40) : 'b'.repeat(40),
      previous: 'initial',
      updated: 1,
      phase: id ? '部署成功' : '已回退',
      finished: true,
      progress: [],
    }))
    vi.mocked(localQueue).mockReturnValue({ submit: vi.fn(), close: vi.fn(), status, run: vi.fn() })
    const repo = mkdtempSync(join(root, 'source-'))
    const git = (...args: string[]) =>
      promisify(execFile)('git', ['-C', repo, ...args], {
        env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
      })
    await git('init', '-q', '-b', 'main')
    await git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '--allow-empty',
      '-qm',
      'base',
    )
    writeFileSync(join(repo, 'change.ts'), 'uncommitted')
    write(ctx, "INSERT INTO projects VALUES('p','工作台','','','',1,1)")
    write(ctx, "INSERT INTO repos VALUES('r','p','',?)", repo)
    vi.mocked(selfRepository).mockReturnValueOnce(repo)
    vi.mocked(webRelease).mockReturnValueOnce('old')
    expect(await invoke('get_self_deployment', {})).toMatchObject({
      phase: '已回退',
      revision: 'b'.repeat(40),
      webRevision: 'a'.repeat(40),
      source: {
        repoId: 'r',
        branch: 'main',
        revision: (await git('rev-parse', 'HEAD')).stdout.trim(),
        dirty: true,
      },
    })
    expect(await invoke('get_self_deployment', {})).toMatchObject({ webRevision: null })
  } finally {
    ctx.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
