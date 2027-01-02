import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const template = join(packageRoot, '_templates/cloudflare/worker-blood')

function packageInfo(): { name: string; version: string } {
  const info: unknown = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  if (typeof info !== 'object' || !info || !('name' in info) || !('version' in info))
    throw new Error('The CLI has no package.json')
  return { name: String(info.name), version: String(info.version) }
}

/** npm takes lower case only, and no spaces. */
function packageName(directory: string): string {
  const name = directory.toLowerCase().replaceAll(/[^a-z0-9._-]+/g, '-')
  return name.replaceAll(/^[._-]+|-+$/g, '') || 'worker'
}

/** Starts a project from the template that `create.sh` uses, built by this CLI. */
export function init(directory: string): string {
  const target = resolve(directory)
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) throw new Error(`Not a directory: ${target}`)
    if (readdirSync(target).length) throw new Error(`Directory is not empty: ${target}`)
  }
  const { name, version } = packageInfo()
  cpSync(template, target, { recursive: true })
  const config = join(target, 'cloudflare.config.ts')
  // The newest local runtime lags behind the date by some days.
  const date = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)
  writeFileSync(config, readFileSync(config, 'utf8').replace('__COMPATIBILITY_DATE__', date))
  // npm leaves files of this name out of packages.
  writeFileSync(
    join(target, '.gitignore'),
    ['.blood/', '.cloudflare/', '.wrangler/', 'build/', 'node_modules/', ''].join('\n'),
  )
  const manifest = {
    name: packageName(basename(target)),
    version: '0.0.0',
    private: true,
    type: 'module',
    scripts: {
      build: 'workers-blood build',
      check: 'workers-blood check',
      deploy: 'workers-blood build && cf deploy',
      dev: 'workers-blood dev',
      start: 'npm run dev',
    },
    devDependencies: { [name]: `^${version}`, cf: 'latest', wrangler: 'latest' },
  }
  writeFileSync(join(target, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return target
}
