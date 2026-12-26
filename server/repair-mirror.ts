// This standalone helper runs only inside the network namespace. Its sole
// connection to the worker is a line protocol for immutable package files.
import { createServer, type ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createReadStream, statSync, existsSync, readFileSync, symlinkSync } from 'node:fs'

const pending = new Map<number, ServerResponse>()
let counter = 0
const local = createServer((req, res) => {
  if (req.method !== 'GET' || !req.url || req.url.length > 900 || counter >= 6500) {
    res.writeHead(403).end()
    return
  }
  const id = ++counter
  pending.set(id, res)
  process.stdout.write(JSON.stringify([id, req.url]) + '\n')
})
const channel = createInterface({ input: process.stdin })
channel.on('line', (line) => {
  const [id, result] = line.split(' ')
  const res = pending.get(Number(id))
  if (!res) return
  pending.delete(Number(id))
  if (result !== 'ok') {
    res.writeHead(403).end()
    return
  }
  const path = '/transfers/' + Number(id)
  const size = statSync(path).size
  if (!size) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-length': size, 'cache-control': 'max-age=60', etag: '"locked-' + id + '"' })
  createReadStream(path)
    .on('error', () => res.destroy())
    .pipe(res)
})
// The registry salt belongs to Bun's cache format for the exact fixed
// loopback registry below. Unknown formats safely miss and use the broker.
if (existsSync('/transfers/cached.json')) {
  for (const spec of JSON.parse(readFileSync('/transfers/cached.json', 'utf8'))) {
    const prefix = '/tmp/bun/' + spec
    const dir = prefix + '@@@1'
    if (existsSync(dir)) {
      try {
        symlinkSync(dir, prefix + '@@127.0.0.1__e3744cf1834038cb@@@1', 'dir')
      } catch {
        /* already populated */
      }
    }
  }
}
local.listen(32846, '127.0.0.1', () => {
  const command = process.argv.slice(2)
  const install = spawn(command[0], command.slice(1), { stdio: ['ignore', 2, 2] })
  install.on('error', () => process.exit(1))
  install.on('close', (code) => process.exit(code ?? 1))
})
