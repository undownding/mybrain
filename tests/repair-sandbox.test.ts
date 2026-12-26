import { afterEach, expect, it, vi } from 'vitest'
import { fixture, host, realRecipes } from './repair-fixture.ts'
import { prepareVerification } from '../server/repair-sandbox.ts'
import { lockedArtifacts, lockedMirror } from '../server/repair-registry.ts'
import type { TestReceipt } from '../server/contracts.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
it.each(['pnpm', 'bun', 'cargo'] as const)(
  '只允许 %s 锁定的公共包，拒绝改名、错误摘要和缺失的离线缓存',
  async (recipe) => {
    const f = fixture(recipe)
    try {
      const file = recipe === 'cargo' ? 'Cargo.lock' : recipe === 'bun' ? 'bun.lock' : 'pnpm-lock.yaml'
      const artifacts = lockedArtifacts(recipe, readFileSync(join(f.repo, file), 'utf8'))
      const path = [...artifacts.keys()].find((p) => !p.startsWith('/index/'))!
      const controller = new AbortController()
      const offline = lockedMirror(f.ctx, { ...f.policy, download: false }, artifacts, controller.signal)
      const online = lockedMirror(f.ctx, f.policy, artifacts, controller.signal)
      const download = vi.fn(async () => new Response('wrong'))
      vi.stubGlobal('fetch', download)
      await expect(offline(path)).rejects.toThrow('离线')
      await expect(online('/private/secret')).rejects.toThrow()
      await expect(online('/../' + path)).rejects.toThrow()
      expect(download).not.toHaveBeenCalled()
      await expect(online(path)).rejects.toThrow()
      vi.stubGlobal('fetch', f.request)
      expect(await online(path)).toEqual(await offline(path))
    } finally {
      f.cleanup()
    }
  },
)
it.skipIf(!host).each(realRecipes)(
  '%s 真实沙箱安装、基线通过、复现失败、修复通过',
  async (recipe) => {
    const f = fixture(recipe)
    vi.stubGlobal('fetch', f.request)
    vi.stubEnv('SECRET_FOR_SANDBOX', 'never-inherit')
    const receipts: TestReceipt[] = []
    try {
      const checks = await prepareVerification(
        f.ctx,
        f.repo,
        f.base,
        f.policy,
        new AbortController().signal,
        (r) => receipts.push(r),
      )
      try {
        expect(await checks.check(f.base, 'baseline', f.policy.commands[0])).toMatchObject({ code: 0 })
        f.put(f.test, f.testCode(1))
        expect((await checks.check(f.commit(), 'reproduction', f.policy.commands[0])).code).not.toBe(0)
        f.put(f.src, f.code(1))
        expect(await checks.check(f.commit(), 'verification', f.policy.commands[0])).toMatchObject({
          code: 0,
        })
        expect(
          await checks.check(f.git('rev-parse', 'HEAD'), 'regression', f.policy.commands[1]),
        ).toMatchObject({ code: 0 })
        expect(receipts.map((r) => r.phase)).toEqual([
          'prepare',
          'baseline',
          'reproduction',
          'verification',
          'regression',
        ])
      } finally {
        await checks.dispose()
      }
    } catch (err) {
      console.error(receipts)
      throw err
    } finally {
      f.cleanup()
    }
  },
  60000,
)

it.skipIf(!host || !process.env.MYBRAIN_TEST_HOST_CACHE).each(['pnpm', 'bun', 'cargo'] as const)(
  '复用宿主 %s 已安装的公共包，全程禁止下载',
  async (recipe) => {
    const f = fixture(recipe)
    const denied = vi.fn(async () => {
      throw Error('不应下载')
    })
    vi.stubGlobal('fetch', denied)
    const receipts: TestReceipt[] = []
    try {
      if (recipe === 'cargo') {
        const hash = '3bd1574e617a9a6c1f8f8181bd7e841e1f20e4277607ef28945765188d6284d4'
        f.put(
          'Cargo.toml',
          '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nitoa="1.0.19"\n',
        )
        f.put(
          'Cargo.lock',
          'version = 4\n[[package]]\nname = "itoa"\nversion = "1.0.19"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "' +
            hash +
            '"\n\n[[package]]\nname = "sample"\nversion = "0.1.0"\ndependencies = ["itoa"]\n',
        )
        f.put(f.src, 'pub fn count() -> i32 { itoa::Buffer::new().format(1).parse().unwrap() }')
      } else {
        const integrity =
          'sha512-xceH2snhtb5M9liqDsmEw56le376mTZkEX/jEb/RxNFyegNul7eNslCXP9FDj/Lcu0X8KEyMceP2ntpaHrDEVA=='
        const lock = recipe === 'pnpm' ? 'pnpm-lock.yaml' : 'bun.lock'
        f.put(
          'package.json',
          JSON.stringify({
            name: 'sample',
            version: '0.1.0',
            scripts: { test: 'node --test tests/*.test.js', check: 'node --check store.js' },
            dependencies: { picocolors: '1.1.1' },
          }),
        )
        f.put(
          lock,
          readFileSync(join(f.repo, lock), 'utf8')
            .replaceAll('fixture', 'picocolors')
            .replaceAll('1.0.0', '1.1.1')
            .replace(/sha512-[\w+/=]+/g, integrity),
        )
        f.put('store.js', "module.exports=require('picocolors').red('1').length")
      }
      const base = f.commit()
      const checks = await prepareVerification(
        f.ctx,
        f.repo,
        base,
        { ...f.policy, download: false },
        new AbortController().signal,
        (r) => receipts.push(r),
      )
      try {
        expect((await checks.check(base, 'baseline', f.policy.commands[0])).code).toBe(0)
        expect(denied).not.toHaveBeenCalled()
        expect(receipts[0].output).toMatch(/离线准备完成|新下载 0/)
      } finally {
        await checks.dispose()
      }
    } catch (e) {
      console.error(receipts)
      throw e
    } finally {
      f.cleanup()
    }
  },
  30000,
)

it.skipIf(!host || !process.env.MYBRAIN_TEST_HOST_CACHE).each(['pnpm', 'bun'] as const)(
  '%s 只取缺少的归档，不重复下载已有依赖',
  async (recipe) => {
    const f = fixture(recipe)
    const integrity =
      'sha512-xceH2snhtb5M9liqDsmEw56le376mTZkEX/jEb/RxNFyegNul7eNslCXP9FDj/Lcu0X8KEyMceP2ntpaHrDEVA=='
    const sources: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      sources.push(url)
      if (url === 'https://registry.npmjs.org/picocolors')
        return new Response(
          JSON.stringify({
            name: 'picocolors',
            'dist-tags': { latest: '1.1.1' },
            time: { '1.1.1': '2020-01-01T00:00:00.000Z' },
            versions: {
              '1.1.1': {
                name: 'picocolors',
                version: '1.1.1',
                dist: {
                  integrity,
                  tarball: 'https://registry.npmjs.org/picocolors/-/picocolors-1.1.1.tgz',
                },
              },
            },
          }),
        )
      if (url.includes('attestations/picocolors')) return new Response('', { status: 404 })
      return f.request(url)
    })
    try {
      const pkg = JSON.parse(readFileSync(join(f.repo, 'package.json'), 'utf8'))
      pkg.dependencies.picocolors = '1.1.1'
      f.put('package.json', JSON.stringify(pkg))
      if (recipe === 'bun') {
        const lock = JSON.parse(readFileSync(join(f.repo, 'bun.lock'), 'utf8'))
        lock.workspaces[''].dependencies = pkg.dependencies
        lock.packages['picocolors'] = ['picocolors@1.1.1', '', {}, integrity]
        f.put('bun.lock', JSON.stringify(lock))
      } else {
        const lock = readFileSync(join(f.repo, 'pnpm-lock.yaml'), 'utf8')
        f.put(
          'pnpm-lock.yaml',
          lock
            .replace(
              'packages:',
              '      picocolors:\n        specifier: 1.1.1\n        version: 1.1.1\npackages:\n  picocolors@1.1.1:\n    resolution: {integrity: ' +
                integrity +
                '}',
            )
            .replace('snapshots:', 'snapshots:\n  picocolors@1.1.1: {}'),
        )
      }
      f.put('store.js', "module.exports=require('picocolors').red('1').length + require('fixture')(1)")
      const base = f.commit()
      const checks = await prepareVerification(
        f.ctx,
        f.repo,
        base,
        f.policy,
        new AbortController().signal,
        () => {},
      )
      try {
        expect((await checks.check(base, 'baseline', f.policy.commands[0])).code).toBe(0)
        expect(sources.filter((s) => s.endsWith('.tgz'))).toEqual([
          'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz',
        ])
      } finally {
        await checks.dispose()
      }
    } catch (e) {
      console.error(sources)
      throw e
    } finally {
      f.cleanup()
    }
  },
  30000,
)

it.skipIf(!host || !process.env.MYBRAIN_TEST_HOST_CACHE)(
  '本项目全量 pnpm 锁与宿主 store，离线可执行 Vitest',
  async () => {
    const f = fixture()
    const denied = vi.fn(async () => {
      throw Error('不应下载')
    })
    vi.stubGlobal('fetch', denied)
    const receipts: TestReceipt[] = []
    try {
      const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
      manifest.scripts.test = 'vitest run tests/sample.test.js'
      f.put('package.json', JSON.stringify(manifest))
      f.put('pnpm-lock.yaml', readFileSync('pnpm-lock.yaml', 'utf8'))
      f.put('tests/sample.test.js', "import {it,expect} from 'vitest'\nit('offline',()=>expect(1).toBe(1))")
      const base = f.commit()
      const checks = await prepareVerification(
        f.ctx,
        f.repo,
        base,
        { ...f.policy, download: false },
        new AbortController().signal,
        (r) => receipts.push(r),
      )
      try {
        const result = await checks.check(base, 'baseline', f.policy.commands[0])
        expect(result.code, result.output).toBe(0)
        expect(denied).not.toHaveBeenCalled()
        expect(receipts[0].output).toContain('离线准备完成')
      } finally {
        await checks.dispose()
      }
    } catch (e) {
      console.error(receipts)
      throw e
    } finally {
      f.cleanup()
    }
  },
  60000,
)

it.skipIf(!host || !process.env.MYBRAIN_TEST_HOST_CACHE)(
  'Cargo 混合缓存只下载缺失的 crate，回执区分索引和归档',
  async () => {
    const f = fixture('cargo')
    const sources: string[] = []
    const receipts: TestReceipt[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      sources.push(String(url))
      return f.request(url)
    })
    try {
      const manifest = readFileSync(join(f.repo, 'Cargo.toml'), 'utf8')
      const lock = readFileSync(join(f.repo, 'Cargo.lock'), 'utf8')
      f.put('Cargo.toml', manifest + 'itoa="1.0.19"\n')
      f.put(
        'Cargo.lock',
        lock.replace('dependencies = ["fixture"]', 'dependencies = ["fixture", "itoa"]') +
          `
[[package]]
name = "itoa"
version = "1.0.19"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "3bd1574e617a9a6c1f8f8181bd7e841e1f20e4277607ef28945765188d6284d4"
`,
      )
      f.put(
        f.src,
        'pub fn count() -> i32 { itoa::Buffer::new().format(fixture::read(1)).parse().unwrap() }',
      )
      const base = f.commit()
      const checks = await prepareVerification(
        f.ctx,
        f.repo,
        base,
        f.policy,
        new AbortController().signal,
        (r) => receipts.push(r),
      )
      try {
        expect((await checks.check(base, 'baseline', f.policy.commands[0])).code).toBe(0)
        expect(sources.sort()).toEqual([
          'https://index.crates.io/fi/xt/fixture',
          'https://static.crates.io/crates/fixture/fixture-1.0.0.crate',
        ])
        expect(receipts[0].output).toContain('宿主归档 1 · 本地归档 0 · 新下载 1 个归档 · 查询元数据 1 次')
      } finally {
        await checks.dispose()
      }
    } finally {
      f.cleanup()
    }
  },
  30000,
)
