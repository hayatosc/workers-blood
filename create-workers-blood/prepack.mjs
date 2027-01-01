import { cpSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const template = join(here, 'template')
rmSync(template, { force: true, recursive: true })
cpSync(join(here, '../_templates/cloudflare/worker-blood'), template, { recursive: true })
renameSync(join(template, '.gitignore'), join(template, 'gitignore'))
