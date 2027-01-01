import { readFileSync, writeFileSync } from 'node:fs'

const path = 'cloudflare.config.ts'
const source = readFileSync(path, 'utf8')
const compatibilityDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
writeFileSync(path, source.replace('__COMPATIBILITY_DATE__', compatibilityDate))
