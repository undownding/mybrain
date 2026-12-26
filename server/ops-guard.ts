import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { OpContext, ReadScope } from './ops-types.ts'
import type { Issue, Memory, Project, Repo, Run } from './contracts.ts'
import { lookup } from './tasks.ts'
import { invalid } from './ext-policy.ts'

export const key = z.string().trim().min(1).max(128)
export const query = z.string().trim().max(200).optional()
export const offset = z.number().int().min(0).max(100000).optional()
export function projectScope(c: ReadScope, requested?: string) {
  if (c.replyProjectId) {
    if (requested && c.replyProjectId !== requested) invalid('请勿在跟进回复中操作其他项目。', 403)
    return c.replyProjectId
  }
  if (c.scope !== 'today' && requested && c.scope !== requested)
    invalid('请到目标项目或今日对话操作。', 403)
  return c.scope === 'today' ? requested : c.scope
}
export function project(c: OpContext, id: string) {
  projectScope(c, id)
  return lookup<Project>(c.ctx, 'projects', id)
}
export function item<T extends 'repos' | 'issues' | 'memories' | 'runs'>(
  c: ReadScope,
  type: T,
  id: string,
) {
  const row = lookup<{ repos: Repo; issues: Issue; memories: Memory; runs: Run }[T]>(c.ctx, type, id)
  projectScope(c, row.projectId)
  return row
}
export function version(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
export function unchanged(value: unknown, before: string) {
  if (version(value) !== before) invalid('目标已变化，请重新查询并确认。', 409)
}
export function display(text: string) {
  return text.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 300)
}
