import { expect, it } from 'vitest'
import { turnResult } from '../server/agent-codex.ts'

it.each([
  '任务受阻\n\n依赖下载需要联网，剩余两项未验证。',
  '## 结论：基线核验受阻，未修改代码\n\n工作树无法读取主仓库的 Git 元数据。',
  '**当前状态：权限不足，已按要求暂停。未修改源码、未合并、未部署。**',
])('识别明确报告受阻的最终答复并保留原文 %s', (summary) => {
  expect(turnResult(summary)).toEqual({ blocked: true, summary })
})

it.each([
  '核查完毕，未修改代码。',
  '## 结论：基线核验受阻，已改用工作树快照完成核查。',
  '修复完成。部分集成测试因沙箱权限不足未执行。',
  '已补齐以下状态的展示用例。\n任务受阻\n权限不足，已按要求暂停。',
])('有效结果中提及阻碍和遗留问题仍可验收 %s', (summary) => {
  expect(turnResult(summary)).toEqual({ summary })
})

it('没有最终答复时不提交验收', () => {
  expect(turnResult('  \n')).toMatchObject({ blocked: true, summary: expect.stringContaining('未返回') })
})
