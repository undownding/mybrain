import { expect, it } from 'vitest'
import { suggestGroup } from '../server/discovery-groups.ts'

const known = (path: string, slug: string, groupName: string) => ({ path, slug, groupName })

it('uses the closest explicit category marker, not the user or project name', () => {
  const repo = { path: '/home/alice/work/个人项目/hello-web', slug: 'Acme/web' }
  const result = suggestGroup(repo, [known('', 'acme/ui', '工作')])
  expect(result.groupName).toBe('个人')
  expect(result.reason).toContain('个人项目')
  expect(suggestGroup({ path: '/Users/me/Work-Projects/API', slug: '' }, []).groupName).toBe('工作')
  expect(suggestGroup({ path: '/home/work/Workspace/personal', slug: '' }, []).groupName).toBe('其他项目')
})

it('learns custom labels from a consistent sibling directory or GitHub owner', () => {
  const folder = '/home/me/Checkout/Acme/'
  const existing = [known(folder + 'old', 'Acme/app', '客户交付'), known(folder + 'x', '', '')]
  expect(suggestGroup({ path: folder + 'new', slug: '' }, existing).groupName).toBe('客户交付')
  expect(suggestGroup({ path: '/tmp/cli', slug: 'ACME/cli' }, existing).groupName).toBe('客户交付')
  expect(suggestGroup({ path: '/tmp/cli', slug: 'AcmeLabs/cli' }, existing).groupName).toBe('开发工具')
})

it('does not learn from a generic parent, missing binding or conflicting prior labels', () => {
  for (const dir of ['/tmp/', '/home/me/', '/home/me/Workspace/', '/dev/repos/', '']) {
    const repo = { path: dir + 'example', slug: '' }
    expect(suggestGroup(repo, [known(dir + 'other', '', '工作')]).groupName).toBe('其他项目')
  }
  const existing = [known('/org/a', 'a/one', '甲'), known('/org/b', 'b/two', '乙')]
  const repo = { path: '/org/example', slug: 'c/server' }
  expect(suggestGroup(repo, existing).groupName).toBe('后端服务')
  expect(suggestGroup(repo, existing)).toEqual(suggestGroup(repo, [...existing].reverse()))
  const mixedOwner = [known('', 'c/one', '甲'), known('', 'C/two', '乙')]
  expect(suggestGroup(repo, mixedOwner).groupName).toBe('后端服务')
  const conflict = [known('/org/a', '', '甲'), known('/else/b', 'c/two', '乙')]
  expect(suggestGroup(repo, conflict).groupName).toBe('后端服务')
})

it('suggests topics from name tokens, with a bounded owner or neutral fallback', () => {
  for (const [name, expected] of [
    ['设计系统', '创作与设计'],
    ['learn-cli', '学习与研究'],
    ['helm_deploy', '基础设施与运维'],
    ['MyMobileApp', '移动应用'],
    ['payment-gateway', '后端服务'],
    ['dashboard', '前端应用'],
    ['my_cli', '开发工具'],
    ['capital', '其他项目'],
  ]) {
    expect(suggestGroup({ path: '/tmp/' + name, slug: '' }, []).groupName).toBe(expected)
  }
  expect(suggestGroup({ path: '/tmp/app', slug: 'Acme/app' }, []).groupName).toBe('GitHub · acme')
})
