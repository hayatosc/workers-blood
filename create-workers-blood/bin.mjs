#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = process.argv[2]
if (!directory) {
  console.error('Usage: npm create workers-blood <directory>')
  process.exit(1)
}

const target = resolve(process.cwd(), directory)
if (existsSync(target) && readdirSync(target).length !== 0) {
  console.error(`Directory is not empty: ${target}`)
  process.exit(1)
}

const blood = spawnSync('blood', ['--version'], { stdio: 'ignore' })
if (blood.error || blood.status !== 0) {
  console.error(
    'Blood is required. Install it from https://github.com/anomalyco/blood before creating a project.',
  )
  process.exit(1)
}

const here = dirname(fileURLToPath(import.meta.url))
const packagedTemplate = join(here, 'template')
const repositoryTemplate = join(here, '../_templates/cloudflare/worker-blood')
const template = existsSync(packagedTemplate) ? packagedTemplate : repositoryTemplate
cpSync(template, target, { recursive: true })
const packedGitignore = join(target, 'gitignore')
if (existsSync(packedGitignore)) renameSync(packedGitignore, join(target, '.gitignore'))

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: target,
    shell: process.platform === 'win32',
    stdio: 'inherit',
  })
  if (result.error || result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

run('npm', ['install', '--no-audit', '--no-fund'])

function recentCompatibilityDate() {
  const fallback = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  try {
    const cli = readFileSync(join(target, 'node_modules/wrangler/wrangler-dist/cli.js'), 'utf8')
    const match = cli.match(/DEFAULT_COMPAT_DATE = "(\d{4}-\d{2}-\d{2})"/)
    if (match) return match[1]
  } catch {
    return fallback
  }
  return fallback
}

const configPath = join(target, 'cloudflare.config.ts')
const config = readFileSync(configPath, 'utf8')
writeFileSync(configPath, config.replace('__COMPATIBILITY_DATE__', recentCompatibilityDate()))

run('blood', ['pkg', 'lock'])
run('blood', ['pkg', 'fetch'])

console.log(`\nCreated ${directory}\n\nNext steps:\n  cd ${directory}\n  npm start`)
