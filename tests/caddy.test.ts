import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const hasCaddy = process.platform === 'linux' && spawnSync('caddy', ['version']).status === 0
const hasCloudflare =
  hasCaddy &&
  spawnSync('caddy', ['list-modules'], { encoding: 'utf8' })
    .stdout.split('\n')
    .includes('dns.providers.cloudflare')
describe.skipIf(!hasCaddy)('MyBrain Caddy site', () => {
  let dir: string, config: string
  const original = 'import other.caddy\n'
  const read = () => readFileSync(config, 'utf8')
  const backups = () => readdirSync(dir).filter((name) => name.startsWith('.mybrain-backup.'))
  function run(...args: string[]) {
    return spawnSync('bash', ['scripts/configure-caddy.sh', '--config', config, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { HOME: dir, TMPDIR: dir, PATH: dir + ':' + process.env.PATH },
    })
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mybrain-caddy-'))
    config = join(dir, 'Caddyfile')
    mkdirSync(join(dir, 'deploy'))
    mkdirSync(join(dir, 'scripts'))
    copyFileSync('scripts/configure-caddy.sh', join(dir, 'scripts/configure-caddy.sh'))
    writeFileSync(config, original)
    writeFileSync(join(dir, 'other.caddy'), 'other.example.test {\n\trespond "private site"\n}\n')
    writeFileSync(join(dir, 'deploy/mybrain.env'), 'exit 57\nMYBRAIN_ORIGIN=https://brain.example.test\n')
    // No access to the actual Caddy service, even on failure paths.
    writeFileSync(join(dir, 'systemctl'), '#!/bin/sh\necho "$*" >> "$HOME/called"\nexit 1\n', {
      mode: 0o700,
    })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it.skipIf(!hasCloudflare)('defaults to DNS-01 and only writes the service token placeholder', () => {
    const { status, stdout, stderr } = run('--dry-run')
    expect(status, stderr).toBe(0)
    expect(stdout).toContain('dns cloudflare {env.CLOUDFLARE_API_TOKEN}')
    expect(stdout).toContain('resolvers 8.8.8.8 8.8.4.4')
    expect(stdout).toContain('propagation_delay 30s')
    expect(stdout + stderr).not.toMatch(/private site|other\.example|0000000000/)
    expect(read()).toBe(original)
    expect(run('--no-reload', '--tls', 'cloudflare').status).toBe(0)
    expect(read()).toContain(stdout)
    expect(read()).not.toContain('0000000000')
    expect(readdirSync(dir)).not.toContain('called')
  })

  it('reports a missing DNS provider without changing files or silently switching issuer', () => {
    writeFileSync(join(dir, 'caddy'), '#!/bin/sh\necho http.handlers.reverse_proxy\n', { mode: 0o700 })
    const { status, stderr } = run('--no-reload')
    expect(status).not.toBe(0)
    expect(stderr).toContain('dns.providers.cloudflare')
    expect(read()).toBe(original)
    expect(backups()).toHaveLength(0)
  })

  it('previews only the target site, without changing the file or invoking reload', () => {
    const { status, stdout, stderr } = run('--dry-run', '--tls', 'internal')
    expect(status, stderr).toBe(0)
    expect(stdout).toContain('brain.example.test {')
    expect(stdout).toContain('tls internal')
    expect(stdout).toContain('reverse_proxy 127.0.0.1:4317')
    expect(stdout).toContain('flush_interval -1')
    expect(stdout).toContain('header_up -Tailscale-User-Login')
    expect(stdout + stderr).not.toMatch(/private site|other\.example|header_up Origin/)
    expect(read()).toBe(original)
    expect(backups()).toHaveLength(0)
    expect(readdirSync(dir)).not.toContain('called')
  })

  it('preserves imports, backs up changes and replaces only one managed site', () => {
    expect(run('--no-reload', '--tls', 'internal').status).toBe(0)
    const first = read()
    expect(first.startsWith(original)).toBe(true)
    expect(readFileSync(join(dir, backups()[0]), 'utf8')).toBe(original)
    expect(run('--no-reload', '--tls', 'internal').status).toBe(0)
    expect(read()).toBe(first)
    expect(backups()).toHaveLength(1)
    expect(run('--no-reload', '--domain', 'new.example.test', '--tls', 'auto').status).toBe(0)
    expect(read()).toContain('new.example.test')
    expect(read()).not.toMatch(/brain\.example|tls internal/)
    expect(read().match(/reverse_proxy/g)).toHaveLength(1)
    expect(backups()).toHaveLength(2)
  })

  it('rejects unsafe input, imported domain conflicts and incomplete managed blocks', () => {
    for (const domain of ['other.example.test', 'invalid\n{}', 'a.b:8888', '*.test', 'https://a.test']) {
      expect(run('--no-reload', '--tls', 'internal', '--domain', domain).status).not.toBe(0)
      expect(read()).toBe(original)
    }
    const broken = original + '# BEGIN MYBRAIN MANAGED SITE\n'
    writeFileSync(config, broken)
    expect(run('--no-reload', '--tls', 'internal').status).not.toBe(0)
    expect(read()).toBe(broken)
    expect(backups()).toHaveLength(0)
  })

  it('restores the prior file on a failed service reload', () => {
    const result = run('--tls', 'internal')
    expect(result.status).not.toBe(0)
    expect(readFileSync(join(dir, 'called'), 'utf8')).toBe('reload caddy\n')
    expect(read()).toBe(original)
    expect(backups()).toHaveLength(1)
  })
})
