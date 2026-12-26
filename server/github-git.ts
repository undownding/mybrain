import { readdir, realpath } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

export function githubEnvironment(cwd: string) {
  // Keep Git away from the user's .netrc, configuration and Git overrides.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin',
    HOME: cwd,
    GH_CONFIG_DIR:
      process.env.GH_CONFIG_DIR ||
      join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || cwd, '.config'), 'gh'),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https',
  }
  for (const key of [
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'HTTPS_PROXY',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ])
    if (process.env[key]) env[key] = process.env[key]
  return env
}

export async function githubObjects(root: string) {
  const objects = join(root, '.git', 'objects')
  if ((await realpath(objects)) !== objects) throw Error()
  for (const dir of [objects, join(objects, 'pack'), join(objects, 'info')]) {
    const entries = await readdir(dir, { withFileTypes: true })
    if (entries.some((e) => e.isSymbolicLink() || e.name === 'alternates')) throw Error()
  }
  return objects
}
