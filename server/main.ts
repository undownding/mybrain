import { buildApp } from './app.ts'
import { authDB, newCode } from './pair.ts'
import { enableGithubCli } from './evidence-github.ts'
enableGithubCli()
const app = await buildApp()
const address = await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT || 4317) })
console.log('MyBrain', address.replace('127.0.0.1', 'localhost'))
if (process.stdout.isTTY || process.env.PRINT_PAIR === '1') {
  const db = authDB()
  console.log('首次访问请配对，10 分钟内有效', newCode(db))
  db.close()
}
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => void app.close())
