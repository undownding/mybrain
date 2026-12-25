import { spawn, execFileSync } from 'node:child_process'
execFileSync('pnpm', ['exec', 'vite', 'build'], { stdio: 'inherit' })
const processes = ['main', 'worker'].map((app) =>
  spawn(process.execPath, ['server/' + app + '.ts'], {
    stdio: 'inherit',
    env: { ...process.env, PRINT_PAIR: '1' },
  }),
)
function stop() {
  processes.forEach((p) => p.kill('SIGTERM'))
}
for (const p of processes)
  p.on('exit', (code) => {
    process.exitCode ||= code || 0
    stop()
  })
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
