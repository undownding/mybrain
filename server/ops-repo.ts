import { z } from 'zod'
import { invalid } from './ext-policy.ts'
import { key, unchanged, version } from './ops-guard.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import { runBash } from './repo-bash.ts'
import { repoChanges, repoGit, repoTarget, repoWrite, safeRepoPath, targetFields } from './repo-target.ts'

// Run only these fixed queries against real Git metadata. The general shell
// sees a filtered snapshot with no gitdir, refs or checkout configuration.
async function queryGit(root: string, command: string) {
  let text: string
  if (/^git status(?: --short(?: --branch)?| -s| -sb| --porcelain)?$/.test(command)) {
    const changes = await repoChanges(root)
    text = changes
      .map((line) => (safeRepoPath(line.slice(3)) ? line : line.slice(0, 3) + '[路径已隐藏]'))
      .join('\n')
  } else if (/^git branch(?: -[av]{1,3}| --all)?$/.test(command)) {
    text = await repoGit(root, [
      'branch',
      '--all',
      '--no-color',
      '--format=%(HEAD) %(refname:short) %(objectname) %(upstream:short)',
    ])
  } else if (command === 'git branch --show-current') {
    text = await repoGit(root, ['branch', '--show-current'])
  } else if (command === 'git worktree list') {
    const trees = await repoGit(root, ['worktree', 'list', '--porcelain', '-z'])
    text = trees
      .split('\0\0')
      .filter(Boolean)
      .map((tree) => {
        const fields = tree.split('\0')
        const name = fields[0].slice(9) === root ? '*' : ' '
        return [name, ...fields.filter((f) => /^(HEAD |branch |detached$)/.test(f))].join(' ')
      })
      .join('\n')
  } else if (/^git rev-parse (?:--short |--abbrev-ref )?HEAD$/.test(command)) {
    text = await repoGit(root, command.split(' ').slice(1))
  } else if (/^git log(?: --oneline| -n ?\d{1,2}| -\d{1,2})*$/.test(command)) {
    const n = Number(command.match(/-(?:n ?)?(\d+)/)?.[1] ?? 10)
    text = await repoGit(root, ['log', '--no-color', '--format=%H %s', '-n', String(Math.min(n, 30))])
  } else if (/^git diff --(?:stat|name-only)(?: HEAD)?$/.test(command)) {
    const stats = await repoGit(root, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--ignore-submodules=all',
      '--numstat',
      '--no-renames',
      '-z',
      'HEAD',
      '--',
    ])
    text = stats
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [added, removed, ...names] = line.split('\t')
        const path = names.join('\t')
        const name = safeRepoPath(path) ? path : '[路径已隐藏]'
        return command.includes('--stat') ? name + '  +' + added + ' -' + removed : name
      })
      .join('\n')
  } else {
    invalid(
      '请单独查询 git status、branch、rev-parse HEAD、log --oneline、diff --stat 或 worktree list。更改用 switch_branch 或 commit_changes。',
    )
  }
  return {
    stdout: text.slice(0, 10000),
    stderr: '',
    exitCode: 0,
    truncated: text.length > 10000,
    timedOut: false,
  }
}

async function switchTarget(c: OpContext, a: { repoId: string; branch: string }) {
  const source = await repoTarget(c, a)
  if (source.branch === a.branch) invalid('已在目标分支，无需切换。')
  if ((await repoChanges(source.root)).length)
    invalid('工作区不干净，请用 git status 核对改动。不会强制切换。')
  const ref = 'refs/heads/' + a.branch
  await repoGit(source.root, ['check-ref-format', ref])
  const revision = (await repoGit(source.root, ['show-ref', '--verify', '--hash', ref])).trim()
  return { source, revision }
}

export const repoTools: OpTool[] = [
  {
    name: 'bash',
    description:
      '查询绑定仓库，传 runId 可查该任务工作树。单独运行 git status -sb、git branch -avv、git log --oneline、git rev-parse HEAD、git diff --stat、git worktree list 查询真实 Git。其他 Bash 命令在过滤后的只读 UTF-8 源码快照运行，可用 grep、find、sed 和管道，无 .git、网络或宿主环境。检查退出码、遗漏及截断。',
    schema: z.object({
      ...targetFields,
      command: z
        .string()
        .trim()
        .min(1)
        .max(4000)
        .regex(/^[^\0]+$/),
    }),
    async prepare(c, a) {
      const { root, branch, revision } = await repoTarget(c, a)
      const git = /^git(?:\s|$)/.test(a.command)
      const result = git ? await queryGit(root, a.command) : await runBash(root, a.command)
      return {
        data: {
          repoId: a.repoId,
          runId: a.runId,
          branch,
          revision,
          source: git ? 'git' : 'snapshot',
          ok: result.exitCode === 0 && !result.truncated,
          ...result,
        },
      }
    },
  },
  {
    name: 'switch_branch',
    description:
      '提议将绑定仓库的干净工作区切换到已存在的本地分支。核对 git branch 后使用，不创建、拉取、强制覆盖或部署。',
    schema: z.object({
      repoId: key,
      branch: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[\p{L}\p{N}_][\p{L}\p{N}._/-]*$/u),
    }),
    async prepare(c, a) {
      const target = await switchTarget(c, a)
      const { source, revision } = target
      return {
        title: '切换本地分支 · ' + a.branch,
        detail: [
          source.root,
          (source.branch || '分离 HEAD') + ' · ' + source.revision,
          '切换到 ' + a.branch + ' · ' + revision,
          '仅切换本机工作区，不推送或部署。',
        ].join('\n'),
        payload: { a, baseline: version(target) },
      }
    },
    apply: repoWrite(async (c, { a, baseline }) => {
      const target = await switchTarget(c, a)
      unchanged(target, baseline)
      await repoGit(target.source.root, [
        'switch',
        '--no-guess',
        '--no-recurse-submodules',
        '--no-overwrite-ignore',
        '--',
        a.branch,
      ])
      const { branch, revision } = await repoTarget(c, a)
      if (branch !== a.branch || revision !== target.revision)
        invalid('切换后状态有变化，请重新核对当前分支。')
      return {
        repoId: a.repoId,
        branch,
        revision,
        message: '已切换到 ' + branch + ' · ' + revision.slice(0, 12),
      }
    }),
  },
]
