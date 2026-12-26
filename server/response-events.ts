import { Readable } from 'node:stream'
import { createInterface } from 'node:readline'

// Both normal replies and isolated web searches use Responses' SSE protocol.
export async function* responseEvents(response: Response) {
  if (!response.body) throw new Error('未收到 ChatGPT 数据流')
  const input = Readable.from(response.body, { objectMode: false })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let bytes = 0
  try {
    for await (const line of lines) {
      bytes += Buffer.byteLength(line) + 1
      if (bytes > 8_000_000) throw Error('ChatGPT 响应过长，请缩小请求范围。')
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') break
      let event
      try {
        event = JSON.parse(data)
      } catch {
        throw new Error('ChatGPT 数据流格式异常，请重试')
      }
      if (!event || typeof event !== 'object') throw Error('ChatGPT 数据流格式异常，请重试')
      yield event
    }
  } finally {
    lines.close()
    input.destroy()
  }
}
