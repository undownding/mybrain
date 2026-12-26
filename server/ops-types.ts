import type { z } from 'zod'
import type { Space } from './contracts.ts'
export type OpContext = {
  replyProjectId?: string
  savedMemo?: import('./memos.ts').MemoReceipt
  ctx: Space
  scope: string
  userId: string | number
  text: string
  now: number
}
export type ReadScope = Pick<OpContext, 'ctx' | 'scope' | 'replyProjectId'>
export type OpPlan = { data: unknown } | { title: string; detail: string; payload: unknown }
export type OpTool = {
  name: string
  description: string
  schema: z.ZodObject
  prepare: (c: OpContext, args: any) => OpPlan | Promise<OpPlan>
  apply?: (c: OpContext, payload: any) => unknown | Promise<unknown>
}
