import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

declare const Bun: {
  TOML: {
    parse(input: string): unknown
  }
}

const scriptDir = dirname(fileURLToPath(import.meta.url))
export const defaultRepoRoot = resolve(scriptDir, '..')

const SKIP_DIRS = new Set(['.git', '.blood', '.wrangler', '.cloudflare', 'node_modules'])

const ALLOWED_ALLOW_UNDEFINED = new Set([
  '_templates/cloudflare/worker-blood/package.blood',
  'tests/workerd/wasm/package.blood',
  'tests/workerd/http/wasm/package.blood',
])

const ALLOWED_ANCESTOR_DIRS = new Set([
  '',
  'examples',
  '_templates',
  '_templates/cloudflare',
  'tests',
  'tests/workerd',
  'tests/workerd/http',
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

const BLOOD_REPO_URL = /^https:\/\/github\.com\/anomalyco\/blood(?:\.git)?$/i
const BLOOD_SKILL_SOURCE = /^github:anomalyco\/blood$/i

type Token =
  | { kind: 'ident'; text: string }
  | { kind: 'string'; value: string }
  | { kind: 'char'; text: string }
  | { kind: 'punct'; text: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toTableList(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter(isRecord)
  }
  return isRecord(value) ? [value] : []
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function isValidUnicodeScalar(code: number): boolean {
  return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
}

function decodeBloodEscape(text: string, pos: number): { char: string; next: number } {
  if (pos >= text.length) {
    return { char: '', next: pos }
  }
  const ch = text[pos]
  switch (ch) {
    case '\\':
      return { char: '\\', next: pos + 1 }
    case '"':
      return { char: '"', next: pos + 1 }
    case "'":
      return { char: "'", next: pos + 1 }
    case 'n':
      return { char: '\n', next: pos + 1 }
    case 'r':
      return { char: '\r', next: pos + 1 }
    case 't':
      return { char: '\t', next: pos + 1 }
    case '0':
      return { char: '\0', next: pos + 1 }
    case 'x': {
      const hex = text.slice(pos + 1, pos + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), next: pos + 3 }
      }
      return { char: 'x', next: pos + 1 }
    }
    case 'u': {
      if (text[pos + 1] === '{') {
        const close = text.indexOf('}', pos + 2)
        if (close !== -1) {
          const hex = text.slice(pos + 2, close)
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            const code = Number.parseInt(hex, 16)
            if (isValidUnicodeScalar(code)) {
              return { char: String.fromCodePoint(code), next: close + 1 }
            }
          }
        }
      } else {
        const hex4 = text.slice(pos + 1, pos + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex4)) {
          const code = Number.parseInt(hex4, 16)
          if (isValidUnicodeScalar(code)) {
            return { char: String.fromCodePoint(code), next: pos + 5 }
          }
        }
      }
      return { char: 'u', next: pos + 1 }
    }
    default:
      return { char: ch, next: pos + 1 }
  }
}

function tryMatchCharLiteral(text: string, start: number): number | null {
  if (text[start] !== "'" || start + 2 >= text.length) {
    return null
  }
  if (text[start + 1] === '\\') {
    const decoded = decodeBloodEscape(text, start + 2)
    if (text[decoded.next] === "'") {
      return decoded.next + 1
    }
    return null
  }
  if (text[start + 1] !== '\n' && text[start + 1] !== "'" && text[start + 2] === "'") {
    return start + 3
  }
  return null
}

function tryMatchRawString(text: string, start: number): { value: string; next: number } | null {
  if (text[start] !== 'r') {
    return null
  }
  let j = start + 1
  while (j < text.length && text[j] === '#') {
    j += 1
  }
  if (text[j] !== '"') {
    return null
  }
  const hashes = j - (start + 1)
  const closing = `"${'#'.repeat(hashes)}`
  const endIdx = text.indexOf(closing, j + 1)
  if (endIdx === -1) {
    return { value: text.slice(j + 1), next: text.length }
  }
  return { value: text.slice(j + 1, endIdx), next: endIdx + closing.length }
}

function tokenizeBlood(text: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const len = text.length

  while (i < len) {
    const ch = text[i]

    if (/\s/.test(ch)) {
      i += 1
      continue
    }

    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2)
      i = nl === -1 ? len : nl + 1
      continue
    }

    if (ch === "'") {
      const charEnd = tryMatchCharLiteral(text, i)
      if (charEnd !== null) {
        tokens.push({ kind: 'char', text: text.slice(i, charEnd) })
        i = charEnd
        continue
      }
    }

    if (ch === 'r') {
      const raw = tryMatchRawString(text, i)
      if (raw !== null) {
        tokens.push({ kind: 'string', value: raw.value })
        i = raw.next
        continue
      }
    }

    if (ch === '"') {
      i += 1
      let value = ''
      while (i < len) {
        const c = text[i]
        if (c === '\\') {
          const decoded = decodeBloodEscape(text, i + 1)
          value += decoded.char
          i = decoded.next
        } else if (c === '"') {
          i += 1
          break
        } else {
          value += c
          i += 1
        }
      }
      tokens.push({ kind: 'string', value })
      continue
    }

    if (/[A-Za-z_]/.test(ch)) {
      const start = i
      i += 1
      while (i < len && /[A-Za-z0-9_]/.test(text[i])) {
        i += 1
      }
      tokens.push({ kind: 'ident', text: text.slice(start, i) })
      continue
    }

    tokens.push({ kind: 'punct', text: ch })
    i += 1
  }

  return tokens
}

function findMatchingClose(
  tokens: Token[],
  openIdx: number,
  openChar: string,
  closeChar: string,
): number | undefined {
  const first = tokens[openIdx]
  if (first === undefined || first.kind !== 'punct' || first.text !== openChar) {
    return undefined
  }
  let depth = 0
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.kind === 'punct') {
      if (tok.text === openChar) {
        depth += 1
      } else if (tok.text === closeChar) {
        depth -= 1
        if (depth === 0) {
          return i
        }
      }
    }
  }
  return undefined
}

function findTopLevelFields(
  tokens: Token[],
  start: number,
  end: number,
  fieldName: string,
): number[] {
  const valueIndices: number[] = []
  let braceDepth = 0
  let bracketDepth = 0
  let parenDepth = 0
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i]
    if (tok.kind === 'punct') {
      if (tok.text === '{') {
        braceDepth += 1
      } else if (tok.text === '}') {
        braceDepth = Math.max(0, braceDepth - 1)
      } else if (tok.text === '[') {
        bracketDepth += 1
      } else if (tok.text === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1)
      } else if (tok.text === '(') {
        parenDepth += 1
      } else if (tok.text === ')') {
        parenDepth = Math.max(0, parenDepth - 1)
      }
      continue
    }
    if (
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      tok.kind === 'ident' &&
      tok.text === fieldName &&
      i + 2 < end
    ) {
      const colon = tokens[i + 1]
      if (colon.kind === 'punct' && colon.text === ':') {
        valueIndices.push(i + 2)
      }
    }
  }
  return valueIndices
}

function readStringListAt(tokens: Token[], openBracketIdx: number): string[] | undefined {
  const closeIdx = findMatchingClose(tokens, openBracketIdx, '[', ']')
  if (closeIdx === undefined) {
    return undefined
  }
  const values: string[] = []
  let braceDepth = 0
  let bracketDepth = 0
  let parenDepth = 0
  for (let i = openBracketIdx + 1; i < closeIdx; i += 1) {
    const tok = tokens[i]
    if (tok.kind === 'punct') {
      if (tok.text === '{') {
        braceDepth += 1
      } else if (tok.text === '}') {
        braceDepth = Math.max(0, braceDepth - 1)
      } else if (tok.text === '[') {
        bracketDepth += 1
      } else if (tok.text === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1)
      } else if (tok.text === '(') {
        parenDepth += 1
      } else if (tok.text === ')') {
        parenDepth = Math.max(0, parenDepth - 1)
      }
      continue
    }
    if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && tok.kind === 'string') {
      values.push(tok.value)
    }
  }
  return values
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

    if (ch === '/' && text[i + 1] === '/') {
      if (i > plainStart) {
        chunks.push(text.slice(plainStart, i))
      }
      const nl = text.indexOf('\n', i + 2)
      i = nl === -1 ? len : nl
      plainStart = i
      continue
    }

    if (ch === "'") {
      const charEnd = tryMatchCharLiteral(text, i)
      if (charEnd !== null) {
        if (i > plainStart) {
          chunks.push(text.slice(plainStart, i))
        }
        chunks.push("''")
        i = charEnd
        plainStart = i
        continue
      }
    }

    if (ch === 'r') {
      const prev = i > 0 ? text[i - 1] : ''
      if (!/[A-Za-z0-9_]/.test(prev)) {
        const raw = tryMatchRawString(text, i)
        if (raw !== null) {
          if (i > plainStart) {
            chunks.push(text.slice(plainStart, i))
          }
          chunks.push(maskSegment(text.slice(i, raw.next)))
          i = raw.next
          plainStart = i
          continue
        }
      }
    }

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

function extractBraceBlockFromMasked(text: string, openBraceIndex: number): string | undefined {
  if (text[openBraceIndex] !== '{') {
    return undefined
  }
  let depth = 0
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return text.slice(openBraceIndex + 1, i)
      }
    }
  }
  return undefined
}

function extractStructBodiesFromMasked(
  text: string,
  structName: string,
): { bodies: string[]; unterminated: boolean } {
  const re = new RegExp(`\\b(?:(?:pub|priv)\\s+)?(?:linear\\s+)?struct\\s+${structName}\\b`, 'g')
  const bodies: string[] = []
  let unterminated = false
  for (const match of text.matchAll(re)) {
    let i = match.index + match[0].length
    while (i < text.length && /\s/.test(text[i])) {
      i += 1
    }
    if (text[i] === '<') {
      let angleDepth = 0
      while (i < text.length) {
        if (text[i] === '<') {
          angleDepth += 1
        } else if (text[i] === '>') {
          angleDepth -= 1
          if (angleDepth === 0) {
            i += 1
            break
          }
        }
        i += 1
      }
      while (i < text.length && /\s/.test(text[i])) {
        i += 1
      }
    }
    if (text.slice(i, i + 5) === 'where' && /\s/.test(text[i + 5] ?? '')) {
      while (i < text.length && text[i] !== '{' && text[i] !== ';') {
        i += 1
      }
    }
    if (text[i] === '{') {
      const body = extractBraceBlockFromMasked(text, i)
      if (body === undefined) {
        unterminated = true
      } else {
        bodies.push(body)
      }
    }
  }
  return { bodies, unterminated }
}

function stripNestedBraces(text: string): string {
  let out = ''
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (depth === 0) {
      out += ch
    }
  }
  return out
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
    const st = statSync(fullPath)
    if (!st.isFile()) {
      errors.push(`${relLabel}: unreadable (not a regular file)`)
      return undefined
    }
    return readFileSync(fullPath, 'utf8')
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    errors.push(`${relLabel}: unreadable (${reason})`)
    return undefined
  }
}

function shouldSkipDir(relPath: string, entryName: string, rootScan: boolean): boolean {
  if (SKIP_DIRS.has(entryName)) {
    return true
  }
  if (!rootScan) {
    return entryName === 'dist'
  }
  return /^examples\/[^/]+\/dist$/.test(relPath)
}

function dirVisitBucket(relPath: string, rootScan: boolean): string {
  if (!rootScan) {
    return 'src'
  }
  const manifestRel = relPath ? `${relPath}/package.blood` : 'package.blood'
  if (isAllowedWasmEntryManifest(manifestRel)) {
    return 'allowed'
  }
  if (ALLOWED_ANCESTOR_DIRS.has(relPath) || /^examples\/[^/]+$/.test(relPath)) {
    return 'ancestor-of-allowed'
  }
  return 'disallowed'
}

function walk(
  rootDir: string,
  dir: string,
  predicate: (relPath: string) => boolean,
  errors: string[],
  rootScan: boolean,
  out: string[] = [],
  ancestors: ReadonlySet<string> = new Set(),
  visitedBuckets: Set<string> = new Set(),
): string[] {
  if (!existsSync(dir)) {
    return out
  }
  const dirRel = relative(rootDir, dir).replaceAll('\\', '/')
  let realDir: string
  try {
    realDir = realpathSync(dir)
  } catch (err) {
    const rel = dirRel || '.'
    const reason = err instanceof Error ? err.message : String(err)
    errors.push(`${rel}: unreadable directory (${reason})`)
    return out
  }
  const bucketKey = `${realDir}\0${dirVisitBucket(dirRel, rootScan)}`
  if (ancestors.has(realDir) || visitedBuckets.has(bucketKey)) {
    return out
  }

  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
  } catch (err) {
    const rel = dirRel || '.'
    const reason = err instanceof Error ? err.message : String(err)
    errors.push(`${rel}: unreadable directory (${reason})`)
    return out
  }

  visitedBuckets.add(bucketKey)
  const nextAncestors = new Set(ancestors)
  nextAncestors.add(realDir)

  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name)
    const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      if (shouldSkipDir(relPath, entry.name, rootScan)) {
        continue
      }
      walk(rootDir, fullPath, predicate, errors, rootScan, out, nextAncestors, visitedBuckets)
    } else if (entry.isSymbolicLink()) {
      if (shouldSkipDir(relPath, entry.name, rootScan)) {
        continue
      }
      let targetStat: ReturnType<typeof statSync>
      try {
        targetStat = statSync(fullPath)
      } catch (err) {
        if (predicate(relPath)) {
          const reason = err instanceof Error ? err.message : String(err)
          errors.push(`${relPath}: unreadable symlink (${reason})`)
        }
        continue
      }
      if (targetStat.isDirectory()) {
        walk(rootDir, fullPath, predicate, errors, rootScan, out, nextAncestors, visitedBuckets)
      } else if (targetStat.isFile()) {
        if (predicate(relPath)) {
          out.push(relPath)
        }
      } else if (predicate(relPath)) {
        errors.push(`${relPath}: unreadable (not a regular file)`)
      }
    } else if (entry.isFile()) {
      if (predicate(relPath)) {
        out.push(relPath)
      }
    } else if (predicate(relPath)) {
      errors.push(`${relPath}: unreadable (not a regular file)`)
    }
  }
  return out
}

function isAllowedWasmEntryManifest(relPath: string): boolean {
  return (
    ALLOWED_ALLOW_UNDEFINED.has(relPath) || /^examples\/[^/]+\/wasm\/package\.blood$/.test(relPath)
  )
}

function hasAllowUndefinedFlag(flag: string): boolean {
  return /(?:^|[,=\s])--allow-undefined(?:$|[,=\s])/.test(flag)
}

function checkRootPackage(rootDir: string, errors: string[]): void {
  if (existsSync(resolve(rootDir, 'package.blood'))) {
    errors.push(
      'root package.blood is forbidden beside workspace.blood; remove it so workspace grants do not conflict with a root capability ceiling',
    )
  }
}

function extractWorkspaceToolchains(workspaceText: string, errors: string[]): string[] {
  const tokens = tokenizeBlood(workspaceText)
  const versions: string[] = []
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const tok = tokens[i]
    const next = tokens[i + 1]
    if (
      tok.kind === 'ident' &&
      tok.text === 'Workspace' &&
      next.kind === 'punct' &&
      next.text === '{'
    ) {
      const closeIdx = findMatchingClose(tokens, i + 1, '{', '}')
      if (closeIdx === undefined) {
        errors.push('workspace.blood: unterminated Workspace block')
        continue
      }
      const fieldIndices = findTopLevelFields(tokens, i + 2, closeIdx, 'toolchain')
      for (const valIdx of fieldIndices) {
        const valTok = tokens[valIdx]
        const version = valTok?.kind === 'string' ? nonEmptyString(valTok.value) : undefined
        if (version !== undefined) {
          versions.push(version)
        } else {
          errors.push('workspace.blood: toolchain field must be a non-empty string')
        }
      }
    }
  }
  return versions
}

function checkToolchainAlignment(rootDir: string, errors: string[]): void {
  const workspaceText = readTextSafe(
    resolve(rootDir, 'workspace.blood'),
    'workspace.blood',
    errors,
    { reportMissing: true },
  )
  const miseLockText = readTextSafe(resolve(rootDir, 'mise.lock'), 'mise.lock', errors, {
    reportMissing: true,
  })
  const packageLockText = readTextSafe(resolve(rootDir, 'package.lock'), 'package.lock', errors, {
    reportMissing: true,
  })

  let wsVersions: string[] = []
  if (workspaceText !== undefined) {
    wsVersions = extractWorkspaceToolchains(workspaceText, errors)
    if (wsVersions.length === 0) {
      errors.push('workspace.blood: missing toolchain version')
    }
  }

  const skillCommits: string[] = []
  if (miseLockText !== undefined) {
    let parsed: unknown
    let parsedOk = false
    try {
      parsed = Bun.TOML.parse(miseLockText)
      parsedOk = true
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      errors.push(`mise.lock: invalid TOML (${reason})`)
    }

    if (parsedOk && !isRecord(parsed)) {
      errors.push('mise.lock: invalid TOML (root must be a table)')
    } else if (isRecord(parsed)) {
      const toolsSection = isRecord(parsed.tools) ? parsed.tools : undefined
      const bloodTools = toTableList(toolsSection?.['github:anomalyco/blood'])
      if (bloodTools.length === 0) {
        errors.push('mise.lock: missing github:anomalyco/blood tool version')
      } else {
        for (const entry of bloodTools) {
          const miseVersion = nonEmptyString(entry.version)
          if (miseVersion === undefined) {
            errors.push('mise.lock: missing github:anomalyco/blood tool version')
          } else {
            for (const wsVersion of wsVersions) {
              if (miseVersion !== wsVersion) {
                errors.push(
                  `toolchain mismatch: workspace.blood pins "${wsVersion}" but mise.lock pins github:anomalyco/blood "${miseVersion}"`,
                )
              }
            }
          }
        }
      }

      const skillsSection = isRecord(parsed.skills) ? parsed.skills : undefined
      const allBloodSkills = toTableList(skillsSection?.blood)
      const bloodSkills = allBloodSkills.filter(
        (entry) => typeof entry.source === 'string' && BLOOD_SKILL_SOURCE.test(entry.source),
      )
      if (bloodSkills.length === 0) {
        errors.push(
          'mise.lock: missing skills.blood entry for source "github:anomalyco/blood" with commit',
        )
      } else {
        for (const entry of bloodSkills) {
          const commit = nonEmptyString(entry.commit)
          if (commit === undefined) {
            errors.push(
              'mise.lock: missing skills.blood entry for source "github:anomalyco/blood" with commit',
            )
          } else {
            skillCommits.push(commit)
          }
        }
      }
    }
  }

  if (packageLockText !== undefined) {
    const tokens = tokenizeBlood(packageLockText)
    const bloodDepCommits: string[] = []
    let sawBloodDep = false
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      const tok = tokens[i]
      const next = tokens[i + 1]
      if (
        tok.kind !== 'ident' ||
        tok.text !== 'LockedDep' ||
        next.kind !== 'punct' ||
        next.text !== '{'
      ) {
        continue
      }
      const closeIdx = findMatchingClose(tokens, i + 1, '{', '}')
      if (closeIdx === undefined) {
        errors.push('package.lock: unterminated LockedDep block')
        continue
      }
      const urlIndices = findTopLevelFields(tokens, i + 2, closeIdx, 'url')
      const isBloodDep = urlIndices.some((idx) => {
        const urlTok = tokens[idx]
        return urlTok?.kind === 'string' && BLOOD_REPO_URL.test(urlTok.value)
      })
      if (!isBloodDep) {
        continue
      }
      sawBloodDep = true
      const commitIndices = findTopLevelFields(tokens, i + 2, closeIdx, 'commit')
      if (commitIndices.length === 0) {
        errors.push('package.lock: Blood LockedDep entry is missing commit')
      } else {
        for (const idx of commitIndices) {
          const commitTok = tokens[idx]
          const commit = commitTok?.kind === 'string' ? nonEmptyString(commitTok.value) : undefined
          if (commit === undefined) {
            errors.push('package.lock: Blood LockedDep entry is missing commit')
          } else {
            bloodDepCommits.push(commit)
          }
        }
      }
    }

    if (!sawBloodDep) {
      errors.push('package.lock: no github.com/anomalyco/blood dependency commits found')
    } else if (skillCommits.length > 0) {
      let reportedMismatch = false
      for (const skillCommit of skillCommits) {
        for (const depCommit of bloodDepCommits) {
          if (depCommit !== skillCommit) {
            errors.push(
              `Blood commit mismatch: mise.lock skills.blood pins "${skillCommit}" but package.lock has "${depCommit}"`,
            )
            reportedMismatch = true
            break
          }
        }
        if (reportedMismatch) {
          break
        }
      }
    }
  }
}

function checkCoreWorkersManifest(rootDir: string, errors: string[]): void {
  const relPath = 'pkg/workers/package.blood'
  const raw = readTextSafe(resolve(rootDir, relPath), relPath, errors, { reportMissing: true })
  if (raw === undefined) {
    return
  }
  const tokens = tokenizeBlood(raw)
  const pkgRanges: Array<{ open: number; close: number }> = []
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const tok = tokens[i]
    const next = tokens[i + 1]
    if (
      tok.kind === 'ident' &&
      tok.text === 'Package' &&
      next.kind === 'punct' &&
      next.text === '{'
    ) {
      const closeIdx = findMatchingClose(tokens, i + 1, '{', '}')
      if (closeIdx === undefined) {
        errors.push(`${relPath}: unterminated Package block`)
        return
      }
      pkgRanges.push({ open: i + 1, close: closeIdx })
      i = closeIdx
    }
  }

  if (pkgRanges.length === 0) {
    errors.push(`${relPath}: missing Package { ... } block`)
    return
  }

  for (const { open, close } of pkgRanges) {
    const capsIndices = findTopLevelFields(tokens, open + 1, close, 'caps')
    const hasEmptyCapsOnly =
      capsIndices.length > 0 &&
      capsIndices.every((valIdx) => {
        const openBracket = tokens[valIdx]
        const closeBracket = tokens[valIdx + 1]
        return (
          openBracket?.kind === 'punct' &&
          openBracket.text === '[' &&
          closeBracket?.kind === 'punct' &&
          closeBracket.text === ']'
        )
      })
    if (!hasEmptyCapsOnly) {
      errors.push(`${relPath}: core workers package must keep top-level caps: []`)
    }

    const depsIndices = findTopLevelFields(tokens, open + 1, close, 'deps')
    if (depsIndices.length > 0) {
      errors.push(
        `${relPath}: core workers package must have zero external runtime dependencies (remove deps:; use test_deps: for tests only)`,
      )
    }

    const ffiIndices = findTopLevelFields(tokens, open + 1, close, 'ffi')
    const allFfiHaveWbWildcard =
      ffiIndices.length > 0 &&
      ffiIndices.every((valIdx) => {
        const ffiIdent = tokens[valIdx]
        const ffiOpen = tokens[valIdx + 1]
        if (
          ffiIdent?.kind !== 'ident' ||
          ffiIdent.text !== 'Ffi' ||
          ffiOpen?.kind !== 'punct' ||
          ffiOpen.text !== '{'
        ) {
          return false
        }
        const ffiClose = findMatchingClose(tokens, valIdx + 1, '{', '}')
        if (ffiClose === undefined) {
          return false
        }
        const symIndices = findTopLevelFields(tokens, valIdx + 2, ffiClose, 'symbols')
        return (
          symIndices.length > 0 &&
          symIndices.every((symValIdx) => {
            const list = readStringListAt(tokens, symValIdx)
            return list !== undefined && list.includes('wb_*')
          })
        )
      })
    if (!allFfiHaveWbWildcard) {
      errors.push(
        `${relPath}: core workers package must declare ffi: Ffi { symbols: ["wb_*", ...] }`,
      )
    }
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
    const tokens = tokenizeBlood(raw)
    let hasAllowUndefined = false
    let unterminatedLdFlags = false
    let bracketDepth = 0
    for (let i = 0; i + 2 < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.kind === 'punct') {
        if (tok.text === '[') {
          bracketDepth += 1
        } else if (tok.text === ']') {
          bracketDepth = Math.max(0, bracketDepth - 1)
        }
        continue
      }
      const colon = tokens[i + 1]
      const open = tokens[i + 2]
      if (
        bracketDepth === 0 &&
        tok.kind === 'ident' &&
        tok.text === 'ld_flags' &&
        colon.kind === 'punct' &&
        colon.text === ':' &&
        open.kind === 'punct' &&
        open.text === '['
      ) {
        const list = readStringListAt(tokens, i + 2)
        if (list === undefined) {
          unterminatedLdFlags = true
          break
        }
        if (list.some(hasAllowUndefinedFlag)) {
          hasAllowUndefined = true
          break
        }
      }
    }
    if (unterminatedLdFlags) {
      errors.push(`${rel}: unterminated ld_flags list`)
    } else if (hasAllowUndefined && !isAllowedWasmEntryManifest(rel)) {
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
  return text.replace(/(?<=\d)_(?=[\dA-Za-z])/g, '')
}

function stripOuterParens(expr: string): string {
  let s = expr.trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0
    let wrapsAll = true
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') {
        depth += 1
      } else if (s[i] === ')') {
        depth -= 1
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false
          break
        }
      }
    }
    if (!wrapsAll) {
      break
    }
    s = s.slice(1, -1).trim()
  }
  return s
}

const DECL_STOP_RE =
  /[;}@]|\b(?:pub|priv|fn|struct|linear|type|const|enum|trait|impl|mod|use|test|service|layer|namespace)\b/g

function extractDeclBodies(source: string, headerRe: RegExp): string[] {
  const decls: string[] = []
  for (const match of source.matchAll(headerRe)) {
    const start = match.index + match[0].length
    DECL_STOP_RE.lastIndex = start
    const stopMatch = DECL_STOP_RE.exec(source)
    const end = stopMatch !== null ? stopMatch.index : source.length
    decls.push(source.slice(start, end).trim())
  }
  return decls
}

function extractWhereClauseFromDecl(declBody: string, baseType: string): string | null {
  const match = new RegExp(`^=\\s*${baseType}\\s+where\\b([\\s\\S]*)$`).exec(declBody)
  return match !== null ? match[1].trim() : null
}

function splitTopLevelConjuncts(clause: string): string[] | null {
  const unwrapped = stripOuterParens(clause)
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < unwrapped.length; i += 1) {
    const ch = unwrapped[i]
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (depth === 0 && ch === '|' && unwrapped[i + 1] === '|') {
      return null
    } else if (depth === 0 && ch === '&' && unwrapped[i + 1] === '&') {
      parts.push(stripOuterParens(unwrapped.slice(start, i)))
      i += 1
      start = i + 1
    }
  }
  parts.push(stripOuterParens(unwrapped.slice(start)))
  return parts
}

function hasClosedRangeRefinement(
  source: string,
  typeName: string,
  baseType: string,
  minLit: string,
  maxLit: string,
): boolean {
  const decls = extractDeclBodies(source, new RegExp(`\\bpub\\s+type\\s+${typeName}\\b`, 'g'))
  if (decls.length === 0) {
    return false
  }
  const lowerRe = new RegExp(`^(?:self\\s*>=\\s*${minLit}|${minLit}\\s*<=\\s*self)$`)
  const upperRe = new RegExp(`^(?:self\\s*<=\\s*${maxLit}|${maxLit}\\s*>=\\s*self)$`)
  return decls.every((decl) => {
    const clause = extractWhereClauseFromDecl(decl, baseType)
    if (clause === null) {
      return false
    }
    const conjuncts = splitTopLevelConjuncts(clause)
    if (conjuncts === null) {
      return false
    }
    return conjuncts.some((c) => lowerRe.test(c)) && conjuncts.some((c) => upperRe.test(c))
  })
}

function hasUpperBoundRefinement(
  source: string,
  typeName: string,
  baseType: string,
  maxIdent: string,
): boolean {
  const decls = extractDeclBodies(source, new RegExp(`\\bpub\\s+type\\s+${typeName}\\b`, 'g'))
  if (decls.length === 0) {
    return false
  }
  const upperRe = new RegExp(`^(?:self\\s*<=\\s*${maxIdent}|${maxIdent}\\s*>=\\s*self)$`)
  return decls.every((decl) => {
    const clause = extractWhereClauseFromDecl(decl, baseType)
    if (clause === null) {
      return false
    }
    const conjuncts = splitTopLevelConjuncts(clause)
    if (conjuncts === null) {
      return false
    }
    return conjuncts.some((c) => upperRe.test(c))
  })
}

function allStructDeclsArePubLinear(source: string, name: string): boolean {
  const matches = [
    ...source.matchAll(
      new RegExp(`\\b(?:(?:pub|priv)\\s+)?(?:linear\\s+)?struct\\s+${name}\\b`, 'g'),
    ),
  ]
  return matches.length > 0 && matches.every((m) => /\bpub\s+linear\s+struct\b/.test(m[0]))
}

function hasOnlyPrivateFields(body: string): boolean {
  const topLevel = stripNestedBraces(body)
  const fields = [...topLevel.matchAll(/(?:(priv|pub)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:/g)]
  return fields.length > 0 && fields.every((m) => m[1] === 'priv')
}

function hasSecureMapHeadersBody(body: string): boolean {
  const topLevel = stripNestedBraces(body)
  const hasPrivateSecureMap = /\bpriv\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*std\.SecureMap</.test(topLevel)
  const hasPlaintextStorage = /:\s*(?:std\.)?Map<|:\s*Vec\s*<\s*\(/.test(topLevel)
  return hasPrivateSecureMap && !hasPlaintextStorage
}

function checkCoreWorkersSources(rootDir: string, errors: string[]): void {
  const { dirExists, entries } = readPackageSources(rootDir, 'pkg/workers/src', errors)
  if (!dirExists) {
    return
  }

  for (const { rel, masked } of entries) {
    if (/\b(?:pub\s+)?fn\s+main\s*\(/.test(masked)) {
      errors.push(
        `${rel}: do not define main() in pkg/workers; it leaks capability requirements to consumers`,
      )
    }
  }

  const allSource = entries.map((e) => e.masked).join('\n')
  const normalizedInts = normalizeIntLiteral(allSource)

  for (const name of CORE_LINEAR_STRUCTS) {
    if (!allStructDeclsArePubLinear(allSource, name)) {
      errors.push(`pkg/workers/src: linear struct \`pub linear struct ${name}\` must be preserved`)
    }
  }

  if (!hasClosedRangeRefinement(normalizedInts, 'StatusCode', 'u16', '100u16', '599u16')) {
    errors.push(
      'pkg/workers/src: refinement type `pub type StatusCode = u16 where self >= 100u16 && self <= 599u16` must be preserved',
    )
  }

  if (!hasClosedRangeRefinement(normalizedInts, 'KvTtl', 'u64', '60u64', '9007199254740991u64')) {
    errors.push(
      'pkg/workers/src: refinement type `pub type KvTtl = u64 where self >= 60u64 && self <= 9_007_199_254_740_991u64` must be preserved',
    )
  }

  const queueMaxDecls = extractDeclBodies(normalizedInts, /\bpub\s+const\s+QUEUE_MAX_DELAY_SEC\b/g)
  if (
    queueMaxDecls.length === 0 ||
    !queueMaxDecls.every((decl) => /^:\s*u64\s*=\s*86400u64$/.test(decl))
  ) {
    errors.push(
      'pkg/workers/src: constant `pub const QUEUE_MAX_DELAY_SEC: u64 = 86400u64` must be preserved',
    )
  }

  if (!hasUpperBoundRefinement(allSource, 'QueueDelay', 'u64', 'QUEUE_MAX_DELAY_SEC')) {
    errors.push(
      'pkg/workers/src: refinement type `pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC` must be preserved',
    )
  }

  for (const name of VALIDATED_KEYS) {
    const { bodies, unterminated } = extractStructBodiesFromMasked(allSource, name)
    if (unterminated || bodies.length === 0 || !bodies.every(hasOnlyPrivateFields)) {
      errors.push(`pkg/workers/src: validated key \`pub struct ${name}\` must be preserved`)
    }
  }

  const headers = extractStructBodiesFromMasked(allSource, 'Headers')
  if (
    headers.unterminated ||
    headers.bodies.length === 0 ||
    !headers.bodies.every(hasSecureMapHeadersBody)
  ) {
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
    if (!allStructDeclsArePubLinear(allSource, name)) {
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

function isEntrypoint(): boolean {
  const entry = process.argv[1]
  if (!entry) {
    return false
  }
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url)
  }
}

if (isEntrypoint()) {
  main()
}
