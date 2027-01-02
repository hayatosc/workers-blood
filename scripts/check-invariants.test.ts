import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkInvariants, defaultRepoRoot } from './check-invariants.ts'

const tempDirs: string[] = []

function makeFixture(overrides: Record<string, string | null> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'wb-invariants-'))
  tempDirs.push(root)

  const baseFiles: Record<string, string> = {
    'workspace.blood': 'Workspace {\n    toolchain: "0.0.29"\n}\n',
    'mise.lock': [
      '[[skills.blood]]',
      'source = "github:anomalyco/blood"',
      'commit = "abc123"',
      '',
      '[[tools."github:anomalyco/blood"]]',
      'version = "0.0.29"',
      '',
    ].join('\n'),
    'package.lock': [
      'Lock {',
      '  deps: [',
      '    LockedDep {',
      '      url: "https://github.com/anomalyco/blood.git"',
      '      commit: "abc123"',
      '    }',
      '  ]',
      '}',
      '',
    ].join('\n'),
    'pkg/workers/package.blood': [
      'Package {',
      '    name: "workers"',
      '    caps: []',
      '    test_deps: [',
      '        Dep { name: "verify", source: .Blood, caps: [] }',
      '    ]',
      '    ffi: Ffi {',
      '        symbols: ["wb_*"]',
      '    }',
      '}',
      '',
    ].join('\n'),
    'pkg/workers/src/core.blood': [
      'pub const QUEUE_MAX_DELAY_SEC: u64 = 86400u64',
      'pub linear struct ResponseToken {}',
      'pub linear struct ResponseWriter {}',
      'pub linear struct QueueMessage<T> {}',
      'pub linear struct R2Multipart {}',
      'pub linear struct IncomingEmail {}',
      'pub linear struct WebSocketClient {}',
      'pub linear struct WorkflowSubscription {}',
      'pub linear struct RpcReply {}',
      'pub type StatusCode = u16 where self >= 100u16 && self <= 599u16',
      'pub type KvTtl = u64 where self >= 60u64 && self <= 9_007_199_254_740_991u64',
      'pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC',
      'pub struct KvKey { priv raw: str }',
      'pub struct R2Key { priv raw: str }',
      'pub struct Headers {',
      '    priv items: std.SecureMap<str, Vec<str>>',
      '}',
      '',
    ].join('\n'),
    'pkg/http/src/adapter.blood': 'pub linear struct SseWriter {}\n',
  }

  for (const [relPath, content] of Object.entries({ ...baseFiles, ...overrides })) {
    if (content === null) {
      continue
    }
    const full = join(root, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }

  return root
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('checkInvariants', () => {
  it('passes on the real repository', () => {
    expect(checkInvariants(defaultRepoRoot)).toEqual([])
  })

  it('passes on valid variations (parenthesized/suffix-underscore bounds, char literals, nested-generic/where Headers, TOML forms, URL without .git)', () => {
    const root = makeFixture({
      'mise.lock': [
        '[[skills . blood]]',
        "source = 'github:anomalyco/blood'",
        'tags = [',
        '  "commit = \\"fake\\""',
        ']',
        '"commit" = \'abc123\'',
        'notes = """',
        'commit = "fake-after-real"',
        '"""',
        '',
        '[[tools . "github:anomalyco/blood"]]',
        '"version" = "\\U00000030.0.29"',
        '',
      ].join('\n'),
      'package.lock':
        'Lock { deps: [LockedDep { url: "https://github.com/anomalyco/blood" commit: "abc123" }] }\n',
      'pkg/workers/src/core.blood': [
        'pub const QUEUE_MAX_DELAY_SEC: u64 = 86_400_u64',
        "pub fn is_quote(b: char) -> bool { b == '\"' || b == '\\'' }",
        'pub linear struct ResponseToken {} pub linear struct ResponseWriter {}',
        'pub linear struct QueueMessage<T> {} pub linear struct R2Multipart {}',
        'pub linear struct IncomingEmail {} pub linear struct WebSocketClient {}',
        'pub linear struct WorkflowSubscription {} pub linear struct RpcReply {}',
        'pub type StatusCode = u16\n    where (self <= 599_u16) && (self >= 100_u16)',
        'pub type KvTtl = u64\n    where (9007199254740991_u64 >= self && 60_u64 <= self)',
        'pub type QueueDelay = u64 where (QUEUE_MAX_DELAY_SEC >= self)',
        'pub struct KvKey { priv raw: str } pub struct R2Key { priv raw: str }',
        'pub struct Headers<Vec<V>> where V: Clone {',
        '    priv items: std.SecureMap<str, Vec<V>>',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(root)).toEqual([])
  })

  it('rejects a root package.blood beside workspace.blood', () => {
    const root = makeFixture({ 'package.blood': 'Package { name: "root" }\n' })
    expect(checkInvariants(root)).toEqual([expect.stringContaining('root package.blood')])
  })

  it('reports unreadable files and directories without throwing', () => {
    const unreadableFile = makeFixture({ 'pkg/workers/package.blood': null })
    mkdirSync(join(unreadableFile, 'pkg/workers/package.blood'), { recursive: true })
    expect(checkInvariants(unreadableFile)).toEqual([
      expect.stringContaining('pkg/workers/package.blood: unreadable'),
    ])

    const unreadableDir = makeFixture({ 'pkg/http/src/adapter.blood': null })
    mkdirSync(join(unreadableDir, 'pkg/http'), { recursive: true })
    writeFileSync(join(unreadableDir, 'pkg/http/src'), 'not a directory\n', 'utf8')
    expect(checkInvariants(unreadableDir)).toEqual([
      expect.stringContaining('pkg/http/src: unreadable directory'),
      expect.stringContaining('SseWriter'),
    ])
  })

  it('follows symlinked directories without looping and flags disallowed aliases in both sort orders', () => {
    const root = makeFixture({ 'pkg/http/src/adapter.blood': null })
    const externalDir = join(root, 'external-http')
    mkdirSync(externalDir, { recursive: true })
    writeFileSync(join(externalDir, 'sse.blood'), 'pub linear struct SseWriter {}\n', 'utf8')
    mkdirSync(join(root, 'pkg/http/src'), { recursive: true })
    symlinkSync(externalDir, join(root, 'pkg/http/src/linked'), 'junction')
    symlinkSync(join(root, 'pkg/http/src'), join(externalDir, 'loop'), 'junction')
    expect(checkInvariants(root)).toEqual([])

    const sharedWasm = mkdtempSync(join(tmpdir(), 'wb-shared-wasm-'))
    tempDirs.push(sharedWasm)
    writeFileSync(
      join(sharedWasm, 'package.blood'),
      'Package { ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] } } }\n',
      'utf8',
    )

    const allowedFirst = makeFixture()
    mkdirSync(join(allowedFirst, 'examples/demo'), { recursive: true })
    symlinkSync(sharedWasm, join(allowedFirst, 'examples/demo/wasm'), 'junction')
    symlinkSync(sharedWasm, join(allowedFirst, 'pkg/zzz-bad'), 'junction')
    expect(checkInvariants(allowedFirst)).toEqual([
      expect.stringContaining('pkg/zzz-bad/package.blood'),
    ])

    const disallowedFirst = makeFixture()
    mkdirSync(join(disallowedFirst, 'examples/demo'), { recursive: true })
    symlinkSync(sharedWasm, join(disallowedFirst, 'aaa-bad'), 'junction')
    symlinkSync(sharedWasm, join(disallowedFirst, 'examples/demo/wasm'), 'junction')
    expect(checkInvariants(disallowedFirst)).toEqual([
      expect.stringContaining('aaa-bad/package.blood'),
    ])
  })

  it('handles single-line/multiline top-level caps and deps and blocks string spoofing', () => {
    const inlineOk = makeFixture({
      'pkg/workers/package.blood':
        'Package { name: "workers", caps: [], ffi: Ffi { symbols: ["wb_*", "wb_extra"] } }\n',
    })
    expect(checkInvariants(inlineOk)).toEqual([])

    const inlineBadDeps = makeFixture({
      'pkg/workers/package.blood':
        'Package { name: "workers", caps: [], deps: [Dep { name: "x" }], ffi: Ffi { symbols: ["wb_*"] } }\n',
    })
    expect(checkInvariants(inlineBadDeps)).toEqual([
      expect.stringContaining('zero external runtime dependencies'),
    ])

    const spoofedCaps = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "caps: []"',
        '    caps: [.Clock]',
        '    test_deps: [',
        '        Dep { name: "verify", source: .Blood, caps: [] }',
        '    ]',
        '    ffi: Ffi { symbols: ["wb_*"] }',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(spoofedCaps)).toEqual([expect.stringContaining('top-level caps: []')])
  })

  it('requires top-level direct string elements in Ffi.symbols and rejects nested struct/call strings', () => {
    const ok = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
        "    quote: '\"'",
        '    caps: []',
        '    ffi: Ffi {',
        '        common: Link { ld_flags: [] }',
        '        symbols: ["wb_\\x2a"]',
        '    }',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(ok)).toEqual([])

    const nestedInField = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
        '    caps: []',
        '    ffi: Ffi {',
        '        common: Link { symbols: ["wb_*"] }',
        '    }',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(nestedInField)).toEqual([expect.stringContaining('ffi: Ffi { symbols:')])

    const nestedInCall = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
        '    caps: []',
        '    ffi: Ffi {',
        '        symbols: [Link("wb_*")]',
        '    }',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(nestedInCall)).toEqual([expect.stringContaining('ffi: Ffi { symbols:')])
  })

  it('catches --allow-undefined across escapes, raw strings, and -Wl, forms while skipping nested cache dirs', () => {
    const escapedUnicode = makeFixture({
      'pkg/d1/package.blood':
        'Package {\n    ffi: Ffi { common: Link { ld_flags: ["--allow\\u002dundefined"] } }\n}\n',
    })
    expect(checkInvariants(escapedUnicode)).toEqual([
      expect.stringContaining('pkg/d1/package.blood'),
    ])

    const rawFlag = makeFixture({
      'pkg/d1/package.blood':
        'Package {\n    ffi: Ffi { common: Link { ld_flags: [r#"--allow-undefined"#] } }\n}\n',
    })
    expect(checkInvariants(rawFlag)).toEqual([expect.stringContaining('pkg/d1/package.blood')])

    const wlFlag = makeFixture({
      'pkg/d1/package.blood':
        'Package {\n    ffi: Ffi { common: Link { ld_flags: ["-Wl,--gc-sections,--allow-undefined"] } }\n}\n',
    })
    expect(checkInvariants(wlFlag)).toEqual([expect.stringContaining('pkg/d1/package.blood')])

    const ok = makeFixture({
      'pkg/d1/package.blood': [
        '/// never add --allow-undefined here',
        'Package {',
        '    name: r#"d1 // ld_flags: ["--allow-undefined"]"#',
        '    ffi: Ffi { common: Link { ld_flags: [Extra { arg: "--allow-undefined" }, flag("--allow-undefined")] } }',
        '}',
        '',
      ].join('\n'),
      'pkg/.blood/deps/foo/package.blood':
        'Package { ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] } } }\n',
    })
    expect(checkInvariants(ok)).toEqual([])
  })

  it('masks strings/raw strings and catches non-line-start fn main()', () => {
    const falseMain = makeFixture({
      'pkg/workers/src/bridge.blood':
        'pub fn bridge_js() -> str {\n    r#"\npub fn main() {}\n"#\n}\n',
    })
    expect(checkInvariants(falseMain)).toEqual([])

    const inlineMain = makeFixture({
      'pkg/workers/src/extra.blood': 'pub fn helper() { fn main() {} }\n',
    })
    expect(checkInvariants(inlineMain)).toEqual([
      expect.stringContaining('do not define main() in pkg/workers'),
    ])

    const spoofedLinear = makeFixture({
      'pkg/workers/src/core.blood': [
        'pub const QUEUE_MAX_DELAY_SEC: u64 = 86400u64',
        'pub struct ResponseToken {}',
        'pub fn fake() -> str { r#"\npub linear struct ResponseToken {}\n"# }',
        'pub linear struct ResponseWriter {}',
        'pub linear struct QueueMessage<T> {}',
        'pub linear struct R2Multipart {}',
        'pub linear struct IncomingEmail {}',
        'pub linear struct WebSocketClient {}',
        'pub linear struct WorkflowSubscription {}',
        'pub linear struct RpcReply {}',
        'pub type StatusCode = u16 where self >= 100u16 && self <= 599u16',
        'pub type KvTtl = u64 where self >= 60u64 && self <= 9_007_199_254_740_991u64',
        'pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC',
        'pub struct KvKey { priv raw: str }',
        'pub struct R2Key { priv raw: str }',
        'pub struct Headers { priv items: std.SecureMap<str, Vec<str>> }',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(spoofedLinear)).toEqual([expect.stringContaining('ResponseToken')])
  })

  it('reports missing SseWriter when pkg/http/src has only test files or is empty', () => {
    const testOnly = makeFixture({
      'pkg/http/src/adapter.blood': null,
      'pkg/http/src/adapter_tests.blood': 'pub linear struct SseWriter {}\n',
    })
    expect(checkInvariants(testOnly)).toEqual([expect.stringContaining('SseWriter')])

    const emptyDir = makeFixture({ 'pkg/http/src/adapter.blood': null })
    mkdirSync(join(emptyDir, 'pkg/http/src'), { recursive: true })
    expect(checkInvariants(emptyDir)).toEqual([expect.stringContaining('SseWriter')])
  })

  it('rejects widened constants/bounds/keys even when compliant decoys exist in another file', () => {
    const root = makeFixture({
      'pkg/workers/src/core.blood': [
        'pub const QUEUE_MAX_DELAY_SEC: u64 = 999999u64',
        'pub linear struct ResponseToken {}',
        'pub linear struct ResponseWriter {}',
        'pub linear struct QueueMessage<T> {}',
        'pub linear struct R2Multipart {}',
        'pub linear struct IncomingEmail {}',
        'pub linear struct WebSocketClient {}',
        'pub linear struct WorkflowSubscription {}',
        'pub type StatusCode = u16 where self >= 100u16 && self <= 599u16 || self == 0u16',
        'pub type KvTtl = u64 where self >= 0u64',
        'pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC || self <= 999999u64',
        'pub struct KvKey { pub raw: str }',
        'pub struct R2Key { priv raw: str }',
        'pub struct Headers { priv items: Map<str, Vec<str>> }',
        '',
      ].join('\n'),
      'pkg/workers/src/decoy.blood': [
        'pub const QUEUE_MAX_DELAY_SEC: u64 = 86400u64',
        'pub type StatusCode = u16 where self >= 100u16 && self <= 599u16',
        'pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC',
        'pub struct KvKey { priv raw: str }',
        'pub struct Headers { priv items: std.SecureMap<str, Vec<str>> }',
        '',
      ].join('\n'),
      'pkg/http/src/adapter.blood': 'pub struct SseWriter {}\n',
    })
    expect(checkInvariants(root)).toEqual([
      expect.stringContaining('RpcReply'),
      expect.stringContaining('StatusCode'),
      expect.stringContaining('KvTtl'),
      expect.stringContaining('QUEUE_MAX_DELAY_SEC'),
      expect.stringContaining('QueueDelay'),
      expect.stringContaining('KvKey'),
      expect.stringContaining('std.SecureMap'),
      expect.stringContaining('SseWriter'),
    ])
  })

  it('fails closed on missing/malformed lockfiles, duplicate drifted TOML tables, and missing commits', () => {
    const missingFiles = makeFixture({ 'mise.lock': null, 'package.lock': null })
    expect(checkInvariants(missingFiles)).toEqual([
      expect.stringContaining('mise.lock: missing'),
      expect.stringContaining('package.lock: missing'),
    ])

    const emptyMiseLock = makeFixture({ 'mise.lock': '' })
    expect(checkInvariants(emptyMiseLock)).toEqual([
      expect.stringContaining('missing github:anomalyco/blood tool version'),
      expect.stringContaining('missing skills.blood entry for source "github:anomalyco/blood"'),
    ])

    const malformedMise = makeFixture({
      'mise.lock': [
        '[[skills.blood]]',
        'source = "github:anomalyco/blood"',
        'commit = "abc123"',
        '[[tools."github:anomalyco/blood"]]',
        'version = "0.0.29"',
        '[[unterminated',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(malformedMise)).toEqual([
      expect.stringContaining('malformed or unterminated TOML table header'),
    ])

    const duplicateDriftedToml = makeFixture({
      'mise.lock': [
        '[[skills.blood]]',
        'source = "github:anomalyco/blood"',
        'commit = "abc123"',
        '[[skills.blood]]',
        'source = "github:anomalyco/blood"',
        'commit = "drifted"',
        '[[tools."github:anomalyco/blood"]]',
        'version = "0.0.29"',
        '[[tools."github:anomalyco/blood"]]',
        'version = "0.0.30"',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(duplicateDriftedToml)).toEqual([
      expect.stringContaining('toolchain mismatch'),
      expect.stringContaining('Blood commit mismatch'),
    ])

    const missingFieldsAllReported = makeFixture({
      'workspace.blood': 'Workspace {}\n',
      'mise.lock':
        '[[tools."github:anomalyco/blood"]]\n\n[[skills.blood]]\nsource = "github:anomalyco/blood"\n',
      'package.lock': [
        'Lock {',
        '  deps: [',
        '    LockedDep { url: "https://github.com/anomalyco/blood.git" commit: "abc123" }',
        '    LockedDep { url: "https://github.com/anomalyco/blood.git" }',
        '  ]',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(missingFieldsAllReported)).toEqual([
      expect.stringContaining('workspace.blood: missing toolchain version'),
      expect.stringContaining('missing github:anomalyco/blood tool version'),
      expect.stringContaining('missing skills.blood entry for source "github:anomalyco/blood"'),
      expect.stringContaining('Blood LockedDep entry is missing commit'),
    ])

    const laterMissingCommitWithValidMise = makeFixture({
      'package.lock': [
        'Lock {',
        '  deps: [',
        '    LockedDep { url: "https://github.com/anomalyco/blood.git" commit: "abc123" }',
        '    LockedDep { url: "https://github.com/anomalyco/blood.git" }',
        '  ]',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(laterMissingCommitWithValidMise)).toEqual([
      expect.stringContaining('Blood LockedDep entry is missing commit'),
    ])

    const missingBloodDeps = makeFixture({
      'package.lock': 'Lock { deps: [] }\n',
    })
    expect(checkInvariants(missingBloodDeps)).toEqual([
      expect.stringContaining('no github.com/anomalyco/blood dependency commits found'),
    ])

    const laterEntryDrift = makeFixture({
      'workspace.blood': 'Workspace {\n    toolchain: "0.0.30"\n}\n',
      'package.lock': [
        'Lock {',
        '  deps: [',
        '    LockedDep { url: "https://github.com/anomalyco/blood.git" commit: "abc123" }',
        '    LockedDep { url: "https://github.com/anomalyco/blood.git" commit: "def456" }',
        '  ]',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(laterEntryDrift)).toEqual([
      expect.stringContaining('toolchain mismatch'),
      expect.stringContaining('Blood commit mismatch'),
    ])
  })
})
