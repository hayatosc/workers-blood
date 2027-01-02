import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
export const defaultRepoRoot = resolve(scriptDir, '..')

const ROOT_SKIP_DIRS = new Set(['.git', '.blood', '.wrangler', '.cloudflare', 'node_modules'])

const ALLOWED_ALLOW_UNDEFINED = new Set([
  '_templates/cloudflare/worker-blood/package.blood',
  'tests/workerd/wasm/package.blood',
  'tests/workerd/http/wasm/package.blood',
])

const CORE_LINEAR_STRUCTS = [
  'ResponseToken',
  'ResponseWriter',
  'QueueMessage',
  'R2Multipart',
  'IncomingEmail',
  'WebSocketClient',
  'WorkflowSubscription',
  'RpcReply',
] as const

const HTTP_LINEAR_STRUCTS = ['SseWriter'] as const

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

function maskSegment(segment: string): string {
  return `"${segment.replace(/[^\n]/g, '')}"`
}

function maskCommentsAndStrings(text: string): string {
  const chunks: string[] = []
  let i = 0
  let plainStart = 0
  const len = text.length

  while (i < len) {
    const ch = text[i]

    // Line comment
    if (ch === '/' && text[i + 1] === '/') {
      if (i > plainStart) {
        chunks.push(text.slice(plainStart, i))
      }
      const nl = text.indexOf('\n', i + 2)
      const stop = nl === -1 ? len : nl
      // strip comment text while keeping newline boundary
      i = stop
      plainStart = i
      continue
    }

    // Raw string: r#"..."#, r##"..."##, etc.
    if (ch === 'r' && i + 1 < len && text[i + 1] === '#') {
      const prev = i > 0 ? text[i - 1] : ''
      if (!/[A-Za-z0-9_]/.test(prev)) {
        let hashes = 0
        let j = i + 1
        while (j < len && text[j] === '#') {
          hashes += 1
          j += 1
        }
        if (j < len && text[j] === '"') {
          if (i > plainStart) {
            chunks.push(text.slice(plainStart, i))
          }
          const closing = `"${'#'.repeat(hashes)}`
          const endIdx = text.indexOf(closing, j + 1)
          const stop = endIdx === -1 ? len : endIdx + closing.length
          chunks.push(maskSegment(text.slice(i, stop)))
          i = stop
          plainStart = i
          continue
        }
      }
    }

    // Regular string literal
    if (ch === '"') {
      if (i > plainStart) {
        chunks.push(text.slice(plainStart, i))
      }
      const start = i
      i += 1
      let escaped = false
      while (i < len) {
        const c = text[i]
        i += 1
        if (escaped) {
          escaped = false
        } else if (c === '\\') {
          escaped = true
        } else if (c === '"') {
          break
        }
      }
      chunks.push(maskSegment(text.slice(start, i)))
      plainStart = i
      continue
    }

    i += 1
  }

  if (plainStart < len) {
    chunks.push(text.slice(plainStart))
  }
  return chunks.join('')
}

function extractDelimitedBlock(
  text: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): string | undefined {
  if (text[openIndex] !== openChar) {
    return undefined
  }
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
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
    } else if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) {
        return text.slice(openIndex + 1, i)
      }
    }
  }
  return undefined
}

function extractBraceBlock(text: string, openBraceIndex: number): string | undefined {
  return extractDelimitedBlock(text, openBraceIndex, '{', '}')
}

function extractBracketList(text: string, openBracketIndex: number): string | undefined {
  return extractDelimitedBlock(text, openBracketIndex, '[', ']')
}

function extractAllBlocks(text: string, headerPattern: RegExp): string[] {
  const flags = headerPattern.flags.includes('g') ? headerPattern.flags : `${headerPattern.flags}g`
  const re = new RegExp(headerPattern.source, flags)
  const blocks: string[] = []
  for (const match of text.matchAll(re)) {
    const openIdx = match.index + match[0].length - 1
    const block = extractBraceBlock(text, openIdx)
    if (block !== undefined) {
      blocks.push(block)
    }
  }
  return blocks
}

function extractTopLevelFields(block: string): string {
  let out = ''
  let braceDepth = 0
  let bracketDepth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i]
    if (inString) {
      if (braceDepth === 0 && bracketDepth <= 1) {
        out += ch
      }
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
      if (braceDepth === 0 && bracketDepth <= 1) {
        out += ch
      }
    } else if (ch === '{') {
      braceDepth += 1
      if (braceDepth === 1 && bracketDepth === 0) {
        out += '{}'
      }
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
    } else if (ch === '[') {
      bracketDepth += 1
      if (braceDepth === 0 && bracketDepth === 1) {
        out += '['
      }
    } else if (ch === ']') {
      if (braceDepth === 0 && bracketDepth === 1) {
        out += ']'
      }
      bracketDepth = Math.max(0, bracketDepth - 1)
    } else if (braceDepth === 0 && bracketDepth <= 1) {
      out += ch
    }
  }
  return out
}

function findTopLevelFfiBlock(pkgBody: string): string | undefined {
  let braceDepth = 0
  let bracketDepth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < pkgBody.length; i += 1) {
    const ch = pkgBody[i]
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
      continue
    }
    if (braceDepth === 0 && bracketDepth === 0) {
      const slice = pkgBody.slice(i)
      const match = /^ffi:\s*Ffi\s*\{/.exec(slice)
      if (match !== null) {
        const prev = i > 0 ? pkgBody[i - 1] : ''
        if (!/[A-Za-z0-9_]/.test(prev)) {
          return extractBraceBlock(pkgBody, i + match[0].length - 1)
        }
      }
    }
    if (ch === '{') {
      braceDepth += 1
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
    } else if (ch === '[') {
      bracketDepth += 1
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1)
    }
  }
  return undefined
}

function extractStringLiterals(text: string): string[] {
  const literals: string[] = []
  let i = 0
  while (i < text.length) {
    if (text[i] === '"') {
      i += 1
      let value = ''
      let escaped = false
      while (i < text.length) {
        const ch = text[i]
        i += 1
        if (escaped) {
          value += ch
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          literals.push(value)
          break
        } else {
          value += ch
        }
      }
      continue
    }
    i += 1
  }
  return literals
}

function readTextSafe(
  fullPath: string,
  relLabel: string,
  errors: string[],
  options: { reportMissing?: boolean } = {},
): string | undefined {
  if (!existsSync(fullPath)) {
    if (options.reportMissing) {
      errors.push(`${relLabel}: missing`)
    }
    return undefined
  }
  try {
    return readFileSync(fullPath, 'utf8')
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    errors.push(`${relLabel}: unreadable (${reason})`)
    return undefined
  }
}

function shouldSkipDir(relPath: string, entryName: string, rootScan: boolean): boolean {
  if (entryName === '.git' || entryName === 'node_modules') {
    return true
  }
  if (!rootScan) {
    return false
  }
  if (!relPath.includes('/') && ROOT_SKIP_DIRS.has(entryName)) {
    return true
  }
  return /^examples\/[^/]+\/dist$/.test(relPath)
}

function walk(
  rootDir: string,
  dir: string,
  predicate: (relPath: string) => boolean,
  errors: string[],
  rootScan: boolean,
  out: string[] = [],
): string[] {
  if (!existsSync(dir)) {
    return out
  }
  let entries: ReturnType<typeof readdirSync>
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    const rel = relative(rootDir, dir).replaceAll('\\', '/') || '.'
    const reason = err instanceof Error ? err.message : String(err)
    errors.push(`${rel}: unreadable directory (${reason})`)
    return out
  }
  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name)
    const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      if (shouldSkipDir(relPath, entry.name, rootScan)) {
        continue
      }
      walk(rootDir, fullPath, predicate, errors, rootScan, out)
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
  const workspaceText = readTextSafe(
    resolve(rootDir, 'workspace.blood'),
    'workspace.blood',
    errors,
    {
      reportMissing: true,
    },
  )
  const miseLockText = readTextSafe(resolve(rootDir, 'mise.lock'), 'mise.lock', errors, {
    reportMissing: true,
  })
  const packageLockText = readTextSafe(resolve(rootDir, 'package.lock'), 'package.lock', errors, {
    reportMissing: true,
  })

  if (workspaceText === undefined || miseLockText === undefined || packageLockText === undefined) {
    return
  }

  const wsVersion = stripLineComments(workspaceText).match(/\btoolchain:\s*"([^"]+)"/)?.[1]
  if (wsVersion === undefined) {
    errors.push('workspace.blood: missing toolchain version')
    return
  }

  const toolBlock = miseLockText.match(
    /\[\[tools\."github:anomalyco\/blood"\]\]([\s\S]*?)(?:\n\[|$)/,
  )?.[1]
  const miseVersion = toolBlock?.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1]
  if (miseVersion === undefined) {
    errors.push('mise.lock: missing github:anomalyco/blood tool version')
  } else if (miseVersion !== wsVersion) {
    errors.push(
      `toolchain mismatch: workspace.blood pins "${wsVersion}" but mise.lock pins github:anomalyco/blood "${miseVersion}"`,
    )
  }

  const skillBlocks = [...miseLockText.matchAll(/\[\[skills\.blood\]\]([\s\S]*?)(?=\n\[|$)/g)].map(
    (m) => m[1],
  )
  const bloodSkillBlock = skillBlocks.find((block) =>
    /^\s*source\s*=\s*"github:anomalyco\/blood"/m.test(block),
  )
  const skillCommit = bloodSkillBlock?.match(/^\s*commit\s*=\s*"([^"]+)"/m)?.[1]
  if (skillCommit === undefined) {
    errors.push(
      'mise.lock: missing skills.blood entry for source "github:anomalyco/blood" with commit',
    )
    return
  }

  const lockedDepBlocks = extractAllBlocks(stripLineComments(packageLockText), /\bLockedDep\s*\{/)
  const bloodDepCommits: string[] = []
  for (const depBlock of lockedDepBlocks) {
    if (!/\burl:\s*"https:\/\/github\.com\/anomalyco\/blood\.git"/.test(depBlock)) {
      continue
    }
    const commit = depBlock.match(/\bcommit:\s*"([^"]+)"/)?.[1]
    if (commit === undefined) {
      errors.push('package.lock: Blood LockedDep entry is missing commit')
    } else {
      bloodDepCommits.push(commit)
    }
  }

  if (bloodDepCommits.length === 0) {
    errors.push('package.lock: no github.com/anomalyco/blood.git dependency commits found')
    return
  }

  for (const depCommit of bloodDepCommits) {
    if (depCommit !== skillCommit) {
      errors.push(
        `Blood commit mismatch: mise.lock skills.blood pins "${skillCommit}" but package.lock has "${depCommit}"`,
      )
      break
    }
  }
}

function checkCoreWorkersManifest(rootDir: string, errors: string[]): void {
  const relPath = 'pkg/workers/package.blood'
  const raw = readTextSafe(resolve(rootDir, relPath), relPath, errors, { reportMissing: true })
  if (raw === undefined) {
    return
  }
  const text = stripLineComments(raw)
  const pkgMatch = /\bPackage\s*\{/.exec(text)
  const pkgBody =
    pkgMatch !== null ? extractBraceBlock(text, pkgMatch.index + pkgMatch[0].length - 1) : undefined
  if (pkgBody === undefined) {
    errors.push(`${relPath}: missing Package { ... } block`)
    return
  }

  const topLevel = extractTopLevelFields(pkgBody)
  if (!/\bcaps:\s*\[\s*\]/.test(topLevel)) {
    errors.push(`${relPath}: core workers package must keep top-level caps: []`)
  }
  if (/\bdeps:\s*\[/.test(topLevel)) {
    errors.push(
      `${relPath}: core workers package must have zero external runtime dependencies (remove deps:; use test_deps: for tests only)`,
    )
  }

  const ffiBody = findTopLevelFfiBlock(pkgBody)
  let hasWbWildcard = false
  if (ffiBody !== undefined) {
    const symbolsMatch = /\bsymbols:\s*\[/.exec(ffiBody)
    if (symbolsMatch !== null) {
      const list = extractBracketList(ffiBody, symbolsMatch.index + symbolsMatch[0].length - 1)
      if (list !== undefined) {
        hasWbWildcard = extractStringLiterals(list).includes('wb_*')
      }
    }
  }
  if (!hasWbWildcard) {
    errors.push(`${relPath}: core workers package must declare ffi: Ffi { symbols: ["wb_*", ...] }`)
  }
}

function checkAllowUndefinedScope(rootDir: string, errors: string[]): void {
  const manifests = walk(
    rootDir,
    rootDir,
    (rel) => rel === 'package.blood' || rel.endsWith('/package.blood'),
    errors,
    true,
  )
  for (const rel of manifests) {
    const raw = readTextSafe(resolve(rootDir, rel), rel, errors)
    if (raw === undefined) {
      continue
    }
    const text = stripLineComments(raw)
    let hasAllowUndefined = false
    for (const match of text.matchAll(/\bld_flags:\s*\[/g)) {
      const list = extractBracketList(text, match.index + match[0].length - 1)
      if (list !== undefined && extractStringLiterals(list).includes('--allow-undefined')) {
        hasAllowUndefined = true
        break
      }
    }
    if (hasAllowUndefined && !isAllowedWasmEntryManifest(rel)) {
      errors.push(
        `${rel}: --allow-undefined is restricted to Wasm entry manifests because it breaks native \`blood test\` in library packages`,
      )
    }
  }
}

function readPackageSources(
  rootDir: string,
  relSrcDir: string,
  errors: string[],
): { dirExists: boolean; entries: Array<{ rel: string; masked: string }> } {
  const srcDir = resolve(rootDir, relSrcDir)
  if (!existsSync(srcDir)) {
    errors.push(`${relSrcDir}: missing source directory`)
    return { dirExists: false, entries: [] }
  }

  const files = walk(
    rootDir,
    srcDir,
    (rel) => rel.endsWith('.blood') && !rel.endsWith('_tests.blood'),
    errors,
    false,
  )
  const entries: Array<{ rel: string; masked: string }> = []
  for (const rel of files) {
    const raw = readTextSafe(resolve(rootDir, rel), rel, errors)
    if (raw !== undefined) {
      entries.push({ rel, masked: maskCommentsAndStrings(raw) })
    }
  }
  return { dirExists: true, entries }
}

function normalizeIntLiteral(text: string): string {
  return text.replace(/(?<=\d)_(?=\d)/g, '')
}

function checkCoreWorkersSources(rootDir: string, errors: string[]): void {
  const { dirExists, entries } = readPackageSources(rootDir, 'pkg/workers/src', errors)
  if (!dirExists) {
    return
  }

  for (const { rel, masked } of entries) {
    if (/^\s*(?:pub\s+)?fn\s+main\s*\(/m.test(masked)) {
      errors.push(
        `${rel}: do not define main() in pkg/workers; it leaks capability requirements to consumers`,
      )
    }
  }

  const allSource = entries.map((e) => e.masked).join('\n')
  const normalizedInts = normalizeIntLiteral(allSource)

  for (const name of CORE_LINEAR_STRUCTS) {
    const pattern = new RegExp(`^\\s*pub\\s+linear\\s+struct\\s+${name}\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(`pkg/workers/src: linear struct \`pub linear struct ${name}\` must be preserved`)
    }
  }

  if (
    !/\bpub\s+type\s+StatusCode\s*=\s*u16\s+where\s+self\s*>=\s*100u16\s*&&\s*self\s*<=\s*599u16\b/.test(
      normalizedInts,
    )
  ) {
    errors.push(
      'pkg/workers/src: refinement type `pub type StatusCode = u16 where self >= 100u16 && self <= 599u16` must be preserved',
    )
  }

  if (
    !/\bpub\s+type\s+KvTtl\s*=\s*u64\s+where\s+self\s*>=\s*60u64\s*&&\s*self\s*<=\s*9007199254740991u64\b/.test(
      normalizedInts,
    )
  ) {
    errors.push(
      'pkg/workers/src: refinement type `pub type KvTtl = u64 where self >= 60u64 && self <= 9_007_199_254_740_991u64` must be preserved',
    )
  }

  if (!/\bpub\s+const\s+QUEUE_MAX_DELAY_SEC\s*:\s*u64\s*=\s*86400u64\b/.test(normalizedInts)) {
    errors.push(
      'pkg/workers/src: constant `pub const QUEUE_MAX_DELAY_SEC: u64 = 86400u64` must be preserved',
    )
  }

  if (
    !/\bpub\s+type\s+QueueDelay\s*=\s*u64\s+where\s+self\s*<=\s*QUEUE_MAX_DELAY_SEC\b/.test(
      allSource,
    )
  ) {
    errors.push(
      'pkg/workers/src: refinement type `pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC` must be preserved',
    )
  }

  for (const name of VALIDATED_KEYS) {
    const pattern = new RegExp(`^\\s*pub\\s+struct\\s+${name}\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(`pkg/workers/src: validated key \`pub struct ${name}\` must be preserved`)
    }
  }

  const headersBlocks = extractAllBlocks(allSource, /^\s*pub\s+struct\s+Headers\s*\{/m)
  if (!headersBlocks.some((body) => /std\.SecureMap</.test(body))) {
    errors.push('pkg/workers/src: pub struct Headers must store entries in std.SecureMap')
  }
}

function checkHttpPackageSources(rootDir: string, errors: string[]): void {
  const { dirExists, entries } = readPackageSources(rootDir, 'pkg/http/src', errors)
  if (!dirExists) {
    return
  }
  const allSource = entries.map((e) => e.masked).join('\n')
  for (const name of HTTP_LINEAR_STRUCTS) {
    const pattern = new RegExp(`^\\s*pub\\s+linear\\s+struct\\s+${name}\\b`, 'm')
    if (!pattern.test(allSource)) {
      errors.push(`pkg/http/src: linear struct \`pub linear struct ${name}\` must be preserved`)
    }
  }
}

export function checkInvariants(rootDir: string = defaultRepoRoot): string[] {
  const errors: string[] = []
  checkRootPackage(rootDir, errors)
  checkToolchainAlignment(rootDir, errors)
  checkCoreWorkersManifest(rootDir, errors)
  checkAllowUndefinedScope(rootDir, errors)
  checkCoreWorkersSources(rootDir, errors)
  checkHttpPackageSources(rootDir, errors)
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
