import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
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

const BLOOD_REPO_URL = /^https:\/\/github\.com\/anomalyco\/blood(?:\.git)?$/

type Token =
  | { kind: 'ident'; text: string }
  | { kind: 'string'; value: string }
  | { kind: 'char'; text: string }
  | { kind: 'punct'; text: string }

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

function decodeTomlEscape(text: string, pos: number): { char: string; next: number } | null {
  if (pos >= text.length) {
    return null
  }
  const ch = text[pos]
  switch (ch) {
    case 'b':
      return { char: '\b', next: pos + 1 }
    case 't':
      return { char: '\t', next: pos + 1 }
    case 'n':
      return { char: '\n', next: pos + 1 }
    case 'f':
      return { char: '\f', next: pos + 1 }
    case 'r':
      return { char: '\r', next: pos + 1 }
    case 'e':
      return { char: '\u001b', next: pos + 1 }
    case '"':
      return { char: '"', next: pos + 1 }
    case '\\':
      return { char: '\\', next: pos + 1 }
    case 'u': {
      const hex4 = text.slice(pos + 1, pos + 5)
      if (/^[0-9a-fA-F]{4}$/.test(hex4)) {
        const code = Number.parseInt(hex4, 16)
        if (isValidUnicodeScalar(code)) {
          return { char: String.fromCodePoint(code), next: pos + 5 }
        }
      }
      return null
    }
    case 'U': {
      const hex8 = text.slice(pos + 1, pos + 9)
      if (/^[0-9a-fA-F]{8}$/.test(hex8)) {
        const code = Number.parseInt(hex8, 16)
        if (isValidUnicodeScalar(code)) {
          return { char: String.fromCodePoint(code), next: pos + 9 }
        }
      }
      return null
    }
    default:
      return null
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
      }
      continue
    }
    if (
      braceDepth === 0 &&
      bracketDepth === 0 &&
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

function extractStructBodiesFromMasked(text: string, structName: string): string[] {
  const re = new RegExp(`\\bpub\\s+struct\\s+${structName}\\b`, 'g')
  const bodies: string[] = []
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
    if (text.slice(i).startsWith('where') && /\s/.test(text[i + 5] ?? '')) {
      while (i < text.length && text[i] !== '{' && text[i] !== ';') {
        i += 1
      }
    }
    if (text[i] === '{') {
      const body = extractBraceBlockFromMasked(text, i)
      if (body !== undefined) {
        bodies.push(body)
      }
    }
  }
  return bodies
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

interface TomlTable {
  path: string[]
  isArray: boolean
  fields: Record<string, string>
}

interface TomlParseResult {
  tables: TomlTable[]
  parseErrors: string[]
}

function readTomlString(text: string, start: number): { value: string; next: number } | null {
  if (text.startsWith('"""', start)) {
    let i = start + 3
    if (text[i] === '\r' && text[i + 1] === '\n') {
      i += 2
    } else if (text[i] === '\n') {
      i += 1
    }
    let value = ''
    while (i < text.length) {
      if (text.startsWith('"""', i)) {
        return { value, next: i + 3 }
      }
      if (text[i] === '\\') {
        const decoded = decodeTomlEscape(text, i + 1)
        if (decoded === null) {
          return null
        }
        value += decoded.char
        i = decoded.next
      } else {
        value += text[i]
        i += 1
      }
    }
    return null
  }
  if (text.startsWith("'''", start)) {
    let i = start + 3
    if (text[i] === '\r' && text[i + 1] === '\n') {
      i += 2
    } else if (text[i] === '\n') {
      i += 1
    }
    const endIdx = text.indexOf("'''", i)
    if (endIdx === -1) {
      return null
    }
    return { value: text.slice(i, endIdx), next: endIdx + 3 }
  }
  if (text[start] === '"') {
    let i = start + 1
    let value = ''
    while (i < text.length && text[i] !== '\n') {
      if (text[i] === '\\') {
        const decoded = decodeTomlEscape(text, i + 1)
        if (decoded === null) {
          return null
        }
        value += decoded.char
        i = decoded.next
      } else if (text[i] === '"') {
        return { value, next: i + 1 }
      } else {
        value += text[i]
        i += 1
      }
    }
    return null
  }
  if (text[start] === "'") {
    const endIdx = text.indexOf("'", start + 1)
    if (endIdx === -1 || text.slice(start + 1, endIdx).includes('\n')) {
      return null
    }
    return { value: text.slice(start + 1, endIdx), next: endIdx + 1 }
  }
  return null
}

function parseTomlKeyPath(raw: string): string[] | null {
  const parts: string[] = []
  let i = 0
  const len = raw.length
  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) {
      i += 1
    }
    if (i >= len) {
      return null
    }
    if (raw[i] === '"' || raw[i] === "'") {
      const str = readTomlString(raw, i)
      if (str === null) {
        return null
      }
      parts.push(str.value)
      i = str.next
    } else {
      const start = i
      while (i < len && /[A-Za-z0-9_-]/.test(raw[i])) {
        i += 1
      }
      if (i === start) {
        return null
      }
      parts.push(raw.slice(start, i))
    }
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) {
      i += 1
    }
    if (i >= len) {
      break
    }
    if (raw[i] !== '.') {
      return null
    }
    i += 1
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) {
      i += 1
    }
    if (i >= len) {
      return null
    }
  }
  return parts.length > 0 ? parts : null
}

function skipTomlBalancedValue(text: string, start: number): number {
  const open = text[start]
  const close = open === '[' ? ']' : '}'
  let depth = 0
  let i = start
  while (i < text.length) {
    const ch = text[i]
    if (ch === '#') {
      const nl = text.indexOf('\n', i + 1)
      i = nl === -1 ? text.length : nl + 1
      continue
    }
    if (ch === '"' || ch === "'") {
      const str = readTomlString(text, i)
      if (str !== null) {
        i = str.next
        continue
      }
    }
    if (ch === open) {
      depth += 1
    } else if (ch === close) {
      depth -= 1
      if (depth === 0) {
        return i + 1
      }
    }
    i += 1
  }
  return text.length
}

function parseTomlTables(text: string): TomlParseResult {
  const tables: TomlTable[] = []
  const parseErrors: string[] = []
  let current: TomlTable = { path: [], isArray: false, fields: {} }
  let i = 0
  const len = text.length

  while (i < len) {
    while (
      i < len &&
      (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')
    ) {
      i += 1
    }
    if (i >= len) {
      break
    }
    if (text[i] === '#') {
      const nl = text.indexOf('\n', i + 1)
      i = nl === -1 ? len : nl + 1
      continue
    }
    if (text[i] === '[') {
      const isArray = text[i + 1] === '['
      const closeToken = isArray ? ']]' : ']'
      const headerStart = i + (isArray ? 2 : 1)
      let j = headerStart
      let closeIdx = -1
      while (j < len && text[j] !== '\n') {
        if (text[j] === '"' || text[j] === "'") {
          const str = readTomlString(text, j)
          if (str !== null) {
            j = str.next
            continue
          }
        }
        if (text.startsWith(closeToken, j)) {
          closeIdx = j
          break
        }
        j += 1
      }
      if (closeIdx === -1) {
        parseErrors.push('mise.lock: malformed or unterminated TOML table header')
        break
      }
      const path = parseTomlKeyPath(text.slice(headerStart, closeIdx))
      if (path === null) {
        parseErrors.push('mise.lock: invalid TOML table header key path')
        const nl = text.indexOf('\n', closeIdx + closeToken.length)
        i = nl === -1 ? len : nl + 1
        continue
      }
      current = { path, isArray, fields: {} }
      tables.push(current)
      const nl = text.indexOf('\n', closeIdx + closeToken.length)
      i = nl === -1 ? len : nl + 1
      continue
    }

    let eqIdx = -1
    let j = i
    while (j < len && text[j] !== '\n') {
      if (text[j] === '"' || text[j] === "'") {
        const str = readTomlString(text, j)
        if (str !== null) {
          j = str.next
          continue
        }
      }
      if (text[j] === '=') {
        eqIdx = j
        break
      }
      j += 1
    }
    const nlIdx = text.indexOf('\n', i)
    if (eqIdx === -1) {
      i = nlIdx === -1 ? len : nlIdx + 1
      continue
    }
    const keyParts = parseTomlKeyPath(text.slice(i, eqIdx))
    let valPos = eqIdx + 1
    while (valPos < len && (text[valPos] === ' ' || text[valPos] === '\t')) {
      valPos += 1
    }
    if (text[valPos] === '"' || text[valPos] === "'") {
      const strVal = readTomlString(text, valPos)
      if (strVal !== null) {
        if (keyParts !== null && keyParts.length === 1) {
          current.fields[keyParts[0]] = strVal.value
        }
        const nl = text.indexOf('\n', strVal.next)
        i = nl === -1 ? len : nl + 1
      } else {
        i = nlIdx === -1 ? len : nlIdx + 1
      }
    } else if (text[valPos] === '[' || text[valPos] === '{') {
      const endVal = skipTomlBalancedValue(text, valPos)
      const nl = text.indexOf('\n', endVal)
      i = nl === -1 ? len : nl + 1
    } else {
      i = nlIdx === -1 ? len : nlIdx + 1
    }
  }

  return { tables, parseErrors }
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
  if (ROOT_SKIP_DIRS.has(entryName)) {
    return true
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
      } else if (targetStat.isFile() && predicate(relPath)) {
        out.push(relPath)
      }
    } else if (entry.isFile() && predicate(relPath)) {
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

function extractWorkspaceToolchain(workspaceText: string): string | undefined {
  const tokens = tokenizeBlood(workspaceText)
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
        return undefined
      }
      const fieldIndices = findTopLevelFields(tokens, i + 2, closeIdx, 'toolchain')
      for (const valIdx of fieldIndices) {
        const valTok = tokens[valIdx]
        if (valTok?.kind === 'string') {
          return valTok.value
        }
      }
    }
  }
  return undefined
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

  let wsVersion: string | undefined
  if (workspaceText !== undefined) {
    wsVersion = extractWorkspaceToolchain(workspaceText)
    if (wsVersion === undefined) {
      errors.push('workspace.blood: missing toolchain version')
    }
  }

  const skillCommits: string[] = []
  if (miseLockText !== undefined) {
    const { tables, parseErrors } = parseTomlTables(miseLockText)
    errors.push(...parseErrors)

    const toolTables = tables.filter(
      (t) =>
        t.isArray &&
        t.path.length === 2 &&
        t.path[0] === 'tools' &&
        t.path[1] === 'github:anomalyco/blood',
    )
    if (toolTables.length === 0) {
      errors.push('mise.lock: missing github:anomalyco/blood tool version')
    } else {
      for (const toolTable of toolTables) {
        const miseVersion = toolTable.fields.version
        if (miseVersion === undefined) {
          errors.push('mise.lock: missing github:anomalyco/blood tool version')
        } else if (wsVersion !== undefined && miseVersion !== wsVersion) {
          errors.push(
            `toolchain mismatch: workspace.blood pins "${wsVersion}" but mise.lock pins github:anomalyco/blood "${miseVersion}"`,
          )
        }
      }
    }

    const bloodSkillTables = tables.filter(
      (t) =>
        t.isArray &&
        t.path.length === 2 &&
        t.path[0] === 'skills' &&
        t.path[1] === 'blood' &&
        t.fields.source === 'github:anomalyco/blood',
    )
    if (bloodSkillTables.length === 0) {
      errors.push(
        'mise.lock: missing skills.blood entry for source "github:anomalyco/blood" with commit',
      )
    } else {
      for (const skillTable of bloodSkillTables) {
        const commit = skillTable.fields.commit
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
        continue
      }
      const urlIndices = findTopLevelFields(tokens, i + 2, closeIdx, 'url')
      const urlTok = urlIndices.length > 0 ? tokens[urlIndices[0]] : undefined
      if (urlTok?.kind !== 'string' || !BLOOD_REPO_URL.test(urlTok.value)) {
        continue
      }
      sawBloodDep = true
      const commitIndices = findTopLevelFields(tokens, i + 2, closeIdx, 'commit')
      const commitTok = commitIndices.length > 0 ? tokens[commitIndices[0]] : undefined
      if (commitTok?.kind !== 'string') {
        errors.push('package.lock: Blood LockedDep entry is missing commit')
      } else {
        bloodDepCommits.push(commitTok.value)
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
  let pkgOpenIdx: number | undefined
  let pkgCloseIdx: number | undefined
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
      if (closeIdx !== undefined) {
        pkgOpenIdx = i + 1
        pkgCloseIdx = closeIdx
        break
      }
    }
  }

  if (pkgOpenIdx === undefined || pkgCloseIdx === undefined) {
    errors.push(`${relPath}: missing Package { ... } block`)
    return
  }

  const capsIndices = findTopLevelFields(tokens, pkgOpenIdx + 1, pkgCloseIdx, 'caps')
  const hasEmptyCapsOnly =
    capsIndices.length > 0 &&
    capsIndices.every((valIdx) => {
      const open = tokens[valIdx]
      const close = tokens[valIdx + 1]
      return (
        open?.kind === 'punct' && open.text === '[' && close?.kind === 'punct' && close.text === ']'
      )
    })
  if (!hasEmptyCapsOnly) {
    errors.push(`${relPath}: core workers package must keep top-level caps: []`)
  }

  const depsIndices = findTopLevelFields(tokens, pkgOpenIdx + 1, pkgCloseIdx, 'deps')
  if (depsIndices.length > 0) {
    errors.push(
      `${relPath}: core workers package must have zero external runtime dependencies (remove deps:; use test_deps: for tests only)`,
    )
  }

  const ffiIndices = findTopLevelFields(tokens, pkgOpenIdx + 1, pkgCloseIdx, 'ffi')
  let hasWbWildcard = false
  for (const valIdx of ffiIndices) {
    const ffiIdent = tokens[valIdx]
    const ffiOpen = tokens[valIdx + 1]
    if (
      ffiIdent?.kind !== 'ident' ||
      ffiIdent.text !== 'Ffi' ||
      ffiOpen?.kind !== 'punct' ||
      ffiOpen.text !== '{'
    ) {
      continue
    }
    const ffiClose = findMatchingClose(tokens, valIdx + 1, '{', '}')
    if (ffiClose === undefined) {
      continue
    }
    const symIndices = findTopLevelFields(tokens, valIdx + 2, ffiClose, 'symbols')
    for (const symValIdx of symIndices) {
      const list = readStringListAt(tokens, symValIdx)
      if (list !== undefined && list.includes('wb_*')) {
        hasWbWildcard = true
        break
      }
    }
    if (hasWbWildcard) {
      break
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
    const tokens = tokenizeBlood(raw)
    let hasAllowUndefined = false
    for (let i = 0; i + 2 < tokens.length; i += 1) {
      const tok = tokens[i]
      const colon = tokens[i + 1]
      const open = tokens[i + 2]
      if (
        tok.kind === 'ident' &&
        tok.text === 'ld_flags' &&
        colon.kind === 'punct' &&
        colon.text === ':' &&
        open.kind === 'punct' &&
        open.text === '['
      ) {
        const list = readStringListAt(tokens, i + 2)
        if (list !== undefined && list.some(hasAllowUndefinedFlag)) {
          hasAllowUndefined = true
          break
        }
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
  /[;}@]|\b(?:pub|priv|fn|struct|linear|type|const|enum|trait|impl|mod|use|test|service|layer|namespace)\b/

function extractTypeDeclarations(source: string, typeName: string): string[] {
  const headerRe = new RegExp(`\\bpub\\s+type\\s+${typeName}\\b`, 'g')
  const decls: string[] = []
  for (const match of source.matchAll(headerRe)) {
    const start = match.index + match[0].length
    const rest = source.slice(start)
    const stopMatch = DECL_STOP_RE.exec(rest)
    const body = (stopMatch !== null ? rest.slice(0, stopMatch.index) : rest).trim()
    decls.push(body)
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
  const decls = extractTypeDeclarations(source, typeName)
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
  const decls = extractTypeDeclarations(source, typeName)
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

function hasSecureMapHeadersBody(body: string): boolean {
  const topLevel = stripNestedBraces(body)
  const hasSecureMapField =
    /(?:^|[,\n;])\s*(?:priv\s+|pub\s+)?[A-Za-z_][A-Za-z0-9_]*\s*:\s*std\.SecureMap</.test(topLevel)
  const hasUnseededMapField =
    /(?:^|[,\n;])\s*(?:priv\s+|pub\s+)?[A-Za-z_][A-Za-z0-9_]*\s*:\s*(?:std\.)?Map</.test(topLevel)
  return hasSecureMapField && !hasUnseededMapField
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
    const pattern = new RegExp(`\\bpub\\s+linear\\s+struct\\s+${name}\\b`)
    if (!pattern.test(allSource)) {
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

  const queueMaxConstDecls = [
    ...normalizedInts.matchAll(/\bpub\s+const\s+QUEUE_MAX_DELAY_SEC\b[^\n;{}]*/g),
  ].map((m) => m[0])
  if (
    queueMaxConstDecls.length === 0 ||
    !queueMaxConstDecls.every((decl) =>
      /\bpub\s+const\s+QUEUE_MAX_DELAY_SEC\s*:\s*u64\s*=\s*86400u64\b/.test(decl),
    )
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
    const bodies = extractStructBodiesFromMasked(allSource, name)
    if (bodies.length === 0 || !bodies.every((body) => /\bpriv\b/.test(stripNestedBraces(body)))) {
      errors.push(`pkg/workers/src: validated key \`pub struct ${name}\` must be preserved`)
    }
  }

  const headersBlocks = extractStructBodiesFromMasked(allSource, 'Headers')
  if (headersBlocks.length === 0 || !headersBlocks.every(hasSecureMapHeadersBody)) {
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
    const pattern = new RegExp(`\\bpub\\s+linear\\s+struct\\s+${name}\\b`)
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
