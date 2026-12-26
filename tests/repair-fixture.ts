import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RepairPolicy } from '../server/contracts.ts'
import { openSpace, write } from '../server/db.ts'
import { setFollowupProject } from '../server/followups.ts'
import { recipes } from '../server/repair-policy.ts'
import { hostTools } from '../server/host-toolchain.ts'

const sandbox =
  spawnSync('bwrap', [
    '--unshare-all',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--',
    '/usr/bin/true',
  ]).status === 0
const binaries = sandbox ? await hostTools() : undefined
const names = ['pnpm', 'bun', 'cargo'] as const
const installed = names.filter((name) => (name === 'cargo' ? binaries?.rust : binaries?.[name]))
if (process.env.MYBRAIN_TEST_HOST_CACHE === '1' && installed.length !== names.length)
  throw Error('宿主缓存验收需要可用的 bubblewrap、pnpm、Bun、Cargo 和 rustc。')
export const host = installed.length > 0
export const realRecipes = host ? installed : names

export function fixture(recipe: RepairPolicy['recipe'] = 'pnpm') {
  const root = mkdtempSync(join(tmpdir(), 'mb-repair-'))
  const repo = join(root, 'sample')
  const ctx = openSpace('work', root)
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repo,
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim()
  const put = (name: string, body: string, cwd = repo) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), body)
  }
  const archive = join(root, 'archive')
  const rust = recipe === 'cargo',
    folder = rust ? 'fixture-1.0.0' : 'package'
  const files = new Map<string, Buffer>()
  if (rust) {
    put(folder + '/Cargo.toml', '[package]\nname="fixture"\nversion="1.0.0"\nedition="2021"\n', archive)
    put(folder + '/src/lib.rs', 'pub fn read(n:i32)->i32{n}', archive)
  } else {
    put(
      folder + '/package.json',
      JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { postinstall: 'exit 77' } }),
      archive,
    )
    put(folder + '/index.js', 'module.exports=n=>n', archive)
  }
  const bytes = (() => {
    try {
      return execFileSync('tar', ['czf', '-', folder], { cwd: archive })
    } catch (e) {
      ctx.db.close()
      rmSync(root, { recursive: true, force: true })
      throw e
    }
  })()
  if (rust) {
    const checksum = createHash('sha256').update(bytes).digest('hex')
    files.set(
      'https://index.crates.io/fi/xt/fixture',
      Buffer.from(
        JSON.stringify({
          name: 'fixture',
          vers: '1.0.0',
          deps: [],
          cksum: checksum,
          features: {},
          yanked: false,
        }) + '\n',
      ),
    )
    files.set('https://static.crates.io/crates/fixture/fixture-1.0.0.crate', bytes)
    put(
      'Cargo.toml',
      '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nfixture="1.0.0"\n',
    )
    put(
      'Cargo.lock',
      'version = 4\n[[package]]\nname = "fixture"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "' +
        checksum +
        '"\n\n[[package]]\nname = "sample"\nversion = "0.1.0"\ndependencies = ["fixture"]\n',
    )
  } else {
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
    files.set('https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz', bytes)
    files.set(
      'https://registry.npmjs.org/fixture',
      Buffer.from(
        JSON.stringify({
          name: 'fixture',
          'dist-tags': { latest: '1.0.0' },
          time: { '1.0.0': '2020-01-01T00:00:00.000Z' },
          versions: {
            '1.0.0': {
              name: 'fixture',
              version: '1.0.0',
              dist: { integrity, tarball: 'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz' },
            },
          },
        }),
      ),
    )
    put(
      'package.json',
      JSON.stringify({
        name: 'sample',
        version: '0.1.0',
        scripts: {
          test: 'node --test tests/*.test.js',
          postinstall: 'exit 88',
          check: 'node --check store.js',
        },
        dependencies: { fixture: '1.0.0' },
      }),
    )
    if (recipe === 'bun') {
      put(
        'bun.lock',
        JSON.stringify({
          lockfileVersion: 1,
          configVersion: 1,
          workspaces: { '': { name: 'sample', dependencies: { fixture: '1.0.0' } } },
          packages: { fixture: ['fixture@1.0.0', '', {}, integrity] },
        }),
      )
    } else
      put(
        'pnpm-lock.yaml',
        `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
importers:
  .:
    dependencies:
      fixture:
        specifier: 1.0.0
        version: 1.0.0
packages:
  fixture@1.0.0:
    resolution: {integrity: ${integrity}}
snapshots:
  fixture@1.0.0: {}
`,
      )
  }
  const src = rust ? 'src/lib.rs' : 'store.js'
  const code = (n: number) =>
    rust
      ? 'pub fn count() -> i32 { fixture::read(' + n + ') }\n'
      : 'module.exports = require("fixture")(' + n + ')\n'
  const test = rust ? 'tests/regression.rs' : 'tests/regression.test.js'
  const testCode = (n: number) =>
    rust
      ? '#[test]\nfn offline_bookmark() { assert_eq!(sample::count(), ' + n + '); }\n'
      : `const assert=require('node:assert/strict')
require('node:test')('offline bookmark',()=>{
  assert.equal(require('../store.js'),${n})
  assert.equal(require('fs').existsSync('.env'),false)
  assert.equal(require('fs').existsSync('.git'),false)
  assert.equal(process.env.SECRET_FOR_SANDBOX,undefined)
})
`
  put(src, code(0))
  put('.env', 'PRIVATE=not-host-data')
  put(
    rust ? 'tests/original.rs' : 'tests/original.test.js',
    rust
      ? '#[test]\nfn baseline(){ assert!(sample::count()>=0); }'
      : "require('node:test')('baseline',()=>require('node:assert')(require('../store.js')>=0))",
  )
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@localhost')
  const commit = () => {
    git('add', '-A')
    git('commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  const base = commit()
  const policy: RepairPolicy = {
    projectId: 'p',
    repoId: 'r',
    mode: 'auto',
    branch: 'main',
    recipe,
    commands: [...recipes[recipe].slice(0, 2)],
    download: true,
    generation: 'unused',
  }
  write(ctx, "INSERT INTO projects VALUES('p','书签项目','','','#aaa',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','local/sample',?)", repo)
  setFollowupProject(ctx, { projectId: 'p', enabled: true })
  const request = async (url: string | URL | Request) => {
    if (String(url) === 'https://registry.npmjs.org/-/npm/v1/attestations/fixture@1.0.0')
      return new Response('', { status: 404 })
    const f = files.get(String(url))
    if (!f) throw Error('Unexpected external URL ' + String(url))
    return new Response(new Uint8Array(f))
  }
  return {
    root,
    repo,
    ctx,
    base,
    put,
    git,
    commit,
    policy,
    code,
    testCode,
    src,
    test,
    request,
    cleanup() {
      ctx.db.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}
