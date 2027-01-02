import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
export const defaultRepoRoot = resolve(scriptDir, '..')

const SKIP_DIRS = new Set(['.git', '.blood', '.wrangler', '.cloudflare', 'node_modules', 'dist'])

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
  'RpcReply',
] as const

const REFINEMENT_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp; expected: string }> = [
  {
    name: 'StatusCode',
    pattern:
      /^\s*pub\s+type\s+StatusCode\s*=\s*u16\s+where\s+self\s*>=\s*100u16\s*&&\s*self\s*<=\s*599u16\s*$/m,
    expected: 'pub type StatusCode = u16 where self >= 100u16 && self <= 599u16',
  },
  {
    name: 'KvTtl',
    pattern:
      /^\s*pub\s+type\s+KvTtl\s*=\s*u64\s+where\s+self\s*>=\s*60u64\s*&&\s*self\s*<=\s*9_007_199_254_740_991u64\s*$/m,
    expected: 'pub type KvTtl = u64 where self >= 60u64 && self <= 9_007_199_254_740_991u64',
  },
  {
    name: 'QueueDelay',
    pattern: /^\s*pub\s+type\s+QueueDelay\s*=\s*u64\s+where\s+self\s*<=\s*QUEUE_MAX_DELAY_SEC\s*$/m,
    expected: 'pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC',
  },
]

const VALIDATED_KEYS = ['KvKey', 'R2Key'] as const

function stripLineComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let inString = false
      let escaped = false
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]
        if (inString) {
          if (escaped) {
            escaped = false
          } else if (ch === '\\') {
            escaped = true
          } else if (ch === '"') {
            inString = false
          }
          continue
        }
        if (ch === '"') {
          inString = true
        } else if (ch === '/' && line[i + 1] === '/') {
          return line.slice(0, i)
        }
      }
      return line
    })
    .join('\n')
}

function readTextSafe(fullPath: string): string | undefined {
  if (!existsSync(fullPath)) {
    return undefined
  }
  return readFileSync(fullPath, 'utf8')
}

function walk(
  rootDir: string,
  dir: string,
  predicate: (relPath: string) => boolean,
  out: string[] = [],
): string[] {
  if (!existsSync(dir)) {
    return out
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue
    }
    const fullPath = resolve(dir, entry.name)
    const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      walk(rootDir, fullPath, predicate, out)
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

function checkRootPackage(rootDir: string, errors: string[]): void {
  if (existsSync(resolve(rootDir, 'package.blood'))) {
    errors.push(
      'root package.blood is forbidden beside workspace.blood; remove it so workspace grants do not conflict with a root capability ceiling',
    )
  }
}

function checkToolchainAlignment(rootDir: string, errors: string[]): void {
  const workspaceText = readTextSafe(resolve(rootDir, 'workspace.blood'))
  const miseLockText = readTextSafe(resolve(rootDir, 'mise.lock'))
  const packageLockText = readTextSafe(resolve(rootDir, 'package.lock'))

  if (workspaceText === undefined) {
    errors.push('workspace.blood is missing')
    return
  }

  const wsVersion = stripLineComments(workspaceText).match(/^\s*toolchain:\s*"([^"]+)"/m)?.[1]
  if (wsVersion === undefined) {
    errors.push('workspace.blood: missing toolchain version')
    return
  }

  if (miseLockText !== undefined) {
    const toolBlock = miseLockText.match(
      /\[\[tools\."github:anomalyco\/blood"\]\]([\s\S]*?)(?:\n\[|$)/,
    )?.[1]
    const miseVersion = toolBlock?.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1]
    if (miseVersion !== undefined && miseVersion !== wsVersion) {
      errors.push(
        `toolchain mismatch: workspace.blood pins "${wsVersion}" but mise.lock pins github:anomalyco/blood "${miseVersion}"`,
      )
    }

    const skillBlock = miseLockText.match(/\[\[skills\.blood\]\]([\s\S]*?)(?:\n\[|$)/)?.[1]
    const skillCommit = skillBlock?.match(/^\s*commit\s*=\s*"([^"]+)"/m)?.[1]
    if (skillCommit !== undefined && packageLockText !== undefined) {
      const bloodDepCommits = [
        ...packageLockText.matchAll(
          /url:\s*"https:\/\/github\.com\/anomalyco\/blood\.git"[\s\S]*?commit:\s*"([^"]+)"/g,
        ),
      ].map((m) => m[1])
      for (const depCommit of bloodDepCommits) {
        if (depCommit !== skillCommit) {
          errors.push(
            `Blood commit mismatch: mise.lock skills.blood pins "${skillCommit}" but package.lock has "${depCommit}"`,
          )
          break
        }
      }
    }
  }
}

function checkCoreWorkersManifest(rootDir: string, errors: string[]): void {
  const relPath = 'pkg/workers/package.blood'
  const raw = readTextSafe(resolve(rootDir, relPath))
  if (raw === undefined) {
    errors.push(`${relPath}: missing core workers package manifest`)
    return
  }
  const text = stripLineComments(raw)
  if (!/^\s*caps:\s*\[\s*\]/m.test(text)) {
    errors.push(`${relPath}: core workers package must keep caps: []`)
  }
  if (/^\s*deps:\s*\[/m.test(text)) {
    errors.push(
      `${relPath}: core workers package must have zero external runtime dependencies (remove deps:; use test_deps: for tests only)`,
    )
  }
  const ffiBody = text.match(/ffi:\s*Ffi\s*\{([^}]*)\}/)?.[1]
  if (ffiBody === undefined || !/\bsymbols:\s*\[\s*"wb_\*"\s*\]/.test(ffiBody)) {
    errors.push(`${relPath}: core workers package must declare ffi: Ffi { symbols: ["wb_*"] }`)
  }
}

function checkAllowUndefinedScope(rootDir: string, errors: string[]): void {
  const manifests = walk(
    rootDir,
    rootDir,
    (rel) => rel === 'package.blood' || rel.endsWith('/package.blood'),
  )
  for (const rel of manifests) {
    const raw = readTextSafe(resolve(rootDir, rel))
    if (raw === undefined) {
      continue
    }
    const text = stripLineComments(raw)
    if (/ld_flags:\s*\[[^\]]*"--allow-undefined"/.test(text) && !isAllowedWasmEntryManifest(rel)) {
      errors.push(
        `${rel}: --allow-undefined is restricted to Wasm entry manifests because it breaks native \`blood test\` in library packages`,
      )
    }
  }
}

function checkCoreWorkersSources(rootDir: string, errors: string[]): void {
  const srcDir = resolve(rootDir, 'pkg/workers/src')
  if (!existsSync(srcDir)) {
    errors.push('pkg/workers/src: missing core workers source directory')
    return
  }

  const files = walk(
    rootDir,
    srcDir,
    (rel) => rel.endsWith('.blood') && !rel.endsWith('_tests.blood'),
  )
  const sources: string[] = []

  for (const rel of files) {
    const raw = readTextSafe(resolve(rootDir, rel))
    if (raw === undefined) {
      continue
    }
    const text = stripLineComments(raw)
    sources.push(text)
    if (/^\s*(?:pub\s+)?fn\s+main\s*\(/m.test(text)) {
      errors.push(
        `${rel}: do not define main() in pkg/workers; it leaks capability requirements to consumers`,
      )
    }
  }

  const allSource = sources.join('\n')

  for (const name of LINEAR_STRUCTS) {
    const pattern = new RegExp(`^\\s*pub\\s+linear\\s+struct\\s+${name}\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(`pkg/workers/src: linear struct \`pub linear struct ${name}\` must be preserved`)
    }
  }

  for (const { pattern, expected } of REFINEMENT_PATTERNS) {
    if (!pattern.test(allSource)) {
      errors.push(`pkg/workers/src: refinement type \`${expected}\` must be preserved`)
    }
  }

  for (const name of VALIDATED_KEYS) {
    const pattern = new RegExp(`^\\s*pub\\s+struct\\s+${name}\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(`pkg/workers/src: validated key \`pub struct ${name}\` must be preserved`)
    }
  }

  const headersBody = allSource.match(/^\s*pub\s+struct\s+Headers\s*\{([^}]*)\}/m)?.[1]
  if (headersBody === undefined || !/std\.SecureMap</.test(headersBody)) {
    errors.push('pkg/workers/src: pub struct Headers must store entries in std.SecureMap')
  }
}

export function checkInvariants(rootDir: string = defaultRepoRoot): string[] {
  const errors: string[] = []
  checkRootPackage(rootDir, errors)
  checkToolchainAlignment(rootDir, errors)
  checkCoreWorkersManifest(rootDir, errors)
  checkAllowUndefinedScope(rootDir, errors)
  checkCoreWorkersSources(rootDir, errors)
  return errors
}

function main(): void {
  const errors = checkInvariants(defaultRepoRoot)
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`error: ${error}`)
    }
    process.exit(1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
