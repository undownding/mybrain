import { execFile } from 'node:child_process'
import { access, constants, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export async function findExecutable(name: string, path: string) {
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    try {
      const executable = await realpath(join(dir, name))
      if (!(await stat(executable)).isFile()) continue
      await access(executable, constants.X_OK)
      return executable
    } catch {
      /* missing or inaccessible PATH entry */
    }
  }
}
export function cargoHome() {
  return process.env.CARGO_HOME || join(homedir(), '.cargo')
}
export function bunHome() {
  return process.env.BUN_INSTALL || join(homedir(), '.bun')
}

// A service PATH often contains only Node and Codex. Resolve native host
// tools without sourcing a shell profile or letting a repo install a toolchain.
export async function hostTools() {
  const path = process.env.PATH ?? ''
  const bun = await findExecutable('bun', [path, join(bunHome(), 'bin')].join(delimiter))
  const pnpm = await findExecutable('pnpm', [dirname(process.execPath), path].join(delimiter))
  const cargo = await findExecutable('cargo', [path, join(cargoHome(), 'bin')].join(delimiter))
  const rust = async () => {
    if (!cargo) return
    if (basename(cargo) !== 'rustup') {
      if (basename(cargo) !== 'cargo') return
      const compiler = await findExecutable('rustc', dirname(cargo))
      if (!compiler) return
      return { cargo, compiler }
    }
    const options = {
      cwd: '/',
      timeout: 5000,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: homedir(),
        RUSTUP_AUTO_INSTALL: '0',
        ...(process.env.RUSTUP_HOME && { RUSTUP_HOME: process.env.RUSTUP_HOME }),
        ...(process.env.RUSTUP_TOOLCHAIN && { RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN }),
      },
    }
    const compiler = await realpath((await run(cargo, ['which', 'rustc'], options)).stdout.trim())
    const tool = await findExecutable('cargo', dirname(compiler))
    const root = dirname(dirname(compiler))
    if (
      basename(compiler) !== 'rustc' ||
      !tool ||
      dirname(tool) !== dirname(compiler) ||
      root === '/' ||
      root === homedir() ||
      root === '/usr'
    )
      return
    await access(join(root, 'lib', 'rustlib'), constants.R_OK)
    return { cargo: tool, compiler, root }
  }
  return {
    pnpm: pnpm && basename(pnpm) === 'pnpm' ? pnpm : undefined,
    bun: bun && basename(bun) === 'bun' ? bun : undefined,
    rust: (await rust().catch(() => undefined)) as
      | { cargo: string; compiler: string; root?: string }
      | undefined,
  }
}
