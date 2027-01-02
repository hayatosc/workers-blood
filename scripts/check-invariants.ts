import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')

const ALLOWED_ALLOW_UNDEFINED = new Set([
  '_templates/cloudflare/worker-blood/package.blood',
  'tests/workerd/wasm/package.blood',
  'tests/workerd/http/wasm/package.blood',
])

const LINEAR_STRUCTS = [
  'ResponseToken',
  'ResponseWriter',
  'QueueMessage',
  'R2Multipart',
  'IncomingEmail',
  'WebSocketClient',
  'WorkflowSubscription',
] as const

const REFINEMENT_TYPES = ['StatusCode', 'KvTtl', 'QueueDelay'] as const

const VALIDATED_KEYS = ['KvKey', 'R2Key'] as const

function walk(dir: string, predicate: (relPath: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') {
      continue
    }
    const fullPath = resolve(dir, entry.name)
    const relPath = relative(repoRoot, fullPath).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      walk(fullPath, predicate, out)
    } else if (predicate(relPath)) {
      out.push(relPath)
    }
  }
  return out
}

function isAllowedWasmEntryManifest(relPath: string): boolean {
  return (
    ALLOWED_ALLOW_UNDEFINED.has(relPath) || /^examples\/[^/]+\/wasm\/package\.blood$/.test(relPath)
  )
}

function checkRootPackage(errors: string[]): void {
  if (existsSync(resolve(repoRoot, 'package.blood'))) {
    errors.push(
      'root package.blood is forbidden beside workspace.blood; remove it so workspace grants do not conflict with a root capability ceiling',
    )
  }
}

function checkCoreWorkersManifest(errors: string[]): void {
  const path = 'pkg/workers/package.blood'
  const text = readFileSync(resolve(repoRoot, path), 'utf8')
  if (!/^\s*caps:\s*\[\s*\]/m.test(text)) {
    errors.push(`${path}: core workers package must keep caps: []`)
  }
  if (/^\s*deps:\s*\[/m.test(text)) {
    errors.push(
      `${path}: core workers package must have zero external runtime dependencies (remove deps:; use test_deps: for tests only)`,
    )
  }
  if (!/ffi:\s*Ffi\s*\{[\s\S]*?symbols:\s*\[\s*"wb_\*"\s*\]/.test(text)) {
    errors.push(`${path}: core workers package must declare ffi: Ffi { symbols: ["wb_*"] }`)
  }
}

function checkAllowUndefinedScope(errors: string[]): void {
  const manifests = walk(
    repoRoot,
    (rel) => rel === 'package.blood' || rel.endsWith('/package.blood'),
  )
  for (const rel of manifests) {
    const text = readFileSync(resolve(repoRoot, rel), 'utf8')
    if (text.includes('--allow-undefined') && !isAllowedWasmEntryManifest(rel)) {
      errors.push(
        `${rel}: --allow-undefined is restricted to Wasm entry manifests because it breaks native \`blood test\` in library packages`,
      )
    }
  }
}

function checkCoreWorkersSources(errors: string[]): void {
  const files = walk(
    resolve(repoRoot, 'pkg/workers/src'),
    (rel) => rel.endsWith('.blood') && !rel.endsWith('_tests.blood'),
  )
  const combined = new Map<string, string>()

  for (const rel of files) {
    const text = readFileSync(resolve(repoRoot, rel), 'utf8')
    combined.set(rel, text)
    if (/^\s*(?:pub\s+)?fn\s+main\s*\(/m.test(text)) {
      errors.push(
        `${rel}: do not define main() in pkg/workers; it leaks capability requirements to consumers`,
      )
    }
  }

  const allSource = [...combined.values()].join('\n')

  for (const name of LINEAR_STRUCTS) {
    const pattern = new RegExp(`^\\s*pub\\s+linear\\s+struct\\s+${name}\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(`pkg/workers/src: linear struct \`pub linear struct ${name}\` must be preserved`)
    }
  }

  for (const name of REFINEMENT_TYPES) {
    const pattern = new RegExp(`^\\s*pub\\s+type\\s+${name}\\s*=[^\\n]*\\bwhere\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(
        `pkg/workers/src: refinement type \`pub type ${name} = ... where ...\` must be preserved`,
      )
    }
  }

  for (const name of VALIDATED_KEYS) {
    const pattern = new RegExp(`^\\s*pub\\s+struct\\s+${name}\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(`pkg/workers/src: validated key \`pub struct ${name}\` must be preserved`)
    }
  }

  const httpSource = combined.get('pkg/workers/src/http.blood') ?? ''
  if (!/std\.SecureMap</.test(httpSource)) {
    errors.push('pkg/workers/src/http.blood: Headers storage must use std.SecureMap')
  }
}

function main(): void {
  const errors: string[] = []
  checkRootPackage(errors)
  checkCoreWorkersManifest(errors)
  checkAllowUndefinedScope(errors)
  checkCoreWorkersSources(errors)

  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`error: ${error}`)
    }
    process.exit(1)
  }
}

main()
