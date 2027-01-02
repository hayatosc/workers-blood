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
      'pub struct KvKey {}',
      'pub struct R2Key {}',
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

  it('passes on valid variations (multiline/reversed bounds, generic Headers, URL without .git)', () => {
    const root = makeFixture({
      'package.lock':
        'Lock { deps: [LockedDep { url: "https://github.com/anomalyco/blood" commit: "abc123" }] }\n',
      'pkg/workers/src/core.blood': [
        'pub const QUEUE_MAX_DELAY_SEC: u64 = 86_400u64',
        'pub linear struct ResponseToken {}',
        'pub linear struct ResponseWriter {}',
        'pub linear struct QueueMessage<T> {}',
        'pub linear struct R2Multipart {}',
        'pub linear struct IncomingEmail {}',
        'pub linear struct WebSocketClient {}',
        'pub linear struct WorkflowSubscription {}',
        'pub linear struct RpcReply {}',
        'pub type StatusCode = u16\n    where self <= 599u16 && self >= 100u16',
        'pub type KvTtl = u64\n    where 9007199254740991u64 >= self && 60u64 <= self',
        'pub type QueueDelay = u64 where QUEUE_MAX_DELAY_SEC >= self',
        'pub struct KvKey {}',
        'pub struct R2Key {}',
        'pub struct Headers<V> {',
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
    expect(checkInvariants(unreadableDir)).toEqual(
      expect.arrayContaining([expect.stringContaining('pkg/http/src: unreadable directory')]),
    )
  })

  it('follows symlinked directories without looping on cycles', () => {
    const root = makeFixture({ 'pkg/http/src/adapter.blood': null })
    const externalDir = join(root, 'external-http')
    mkdirSync(externalDir, { recursive: true })
    writeFileSync(join(externalDir, 'sse.blood'), 'pub linear struct SseWriter {}\n', 'utf8')
    mkdirSync(join(root, 'pkg/http/src'), { recursive: true })
    symlinkSync(externalDir, join(root, 'pkg/http/src/linked'))
    symlinkSync(join(root, 'pkg/http/src'), join(externalDir, 'loop'))
    expect(checkInvariants(root)).toEqual([])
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

  it('requires top-level symbols inside top-level Ffi and decodes escapes/raw strings', () => {
    const ok = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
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

    const nestedSymbols = makeFixture({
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
    expect(checkInvariants(nestedSymbols)).toEqual([expect.stringContaining('ffi: Ffi { symbols:')])
  })

  it('handles raw strings, escapes, and quoted brackets in --allow-undefined checks', () => {
    const bad = makeFixture({
      'pkg/d1/package.blood':
        'Package {\n    ffi: Ffi { common: Link { ld_flags: [r#"-Wl,foo"]"#, "--allow-\\u{75}ndefined"] } }\n}\n',
    })
    expect(checkInvariants(bad)).toEqual([expect.stringContaining('pkg/d1/package.blood')])

    const ok = makeFixture({
      'pkg/d1/package.blood': [
        '/// never add --allow-undefined here',
        'Package {',
        '    name: r#"d1 // ld_flags: ["--allow-undefined"]"#',
        '}',
        '',
      ].join('\n'),
      '.blood/deps/foo/package.blood':
        'Package { ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] } } }\n',
    })
    expect(checkInvariants(ok)).toEqual([])
  })

  it('masks string and raw-string contents during declaration and main() checks', () => {
    const falseMain = makeFixture({
      'pkg/workers/src/bridge.blood':
        'pub fn bridge_js() -> str {\n    r#"\npub fn main() {}\n"#\n}\n',
    })
    expect(checkInvariants(falseMain)).toEqual([])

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
        'pub struct KvKey {}',
        'pub struct R2Key {}',
        'pub struct Headers { priv items: std.SecureMap<str, Vec<str>> }',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(spoofedLinear)).toEqual([expect.stringContaining('ResponseToken')])
  })

  it('reports missing SseWriter when pkg/http/src has only test files or is empty', () => {
    const testOnly = makeFixture({
      'pkg/http/src/adapter.blood': null,
      'pkg/http/src/adapter_tests.blood': 'test "noop" {}\n',
    })
    expect(checkInvariants(testOnly)).toEqual([expect.stringContaining('SseWriter')])
  })

  it('rejects widened QUEUE_MAX_DELAY_SEC, removed linear structs, weakened bounds, and non-SecureMap Headers', () => {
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
        'pub type StatusCode = u16 where self >= 100u16 && self <= 599u16',
        'pub type KvTtl = u64 where self >= 0u64',
        'pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC',
        'pub struct KvKey {}',
        'pub struct R2Key {}',
        'pub struct Headers { priv items: Map<str, Vec<str>> }',
        '',
      ].join('\n'),
      'pkg/http/src/adapter.blood': 'pub struct SseWriter {}\n',
    })
    expect(checkInvariants(root)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('QUEUE_MAX_DELAY_SEC'),
        expect.stringContaining('RpcReply'),
        expect.stringContaining('SseWriter'),
        expect.stringContaining('KvTtl'),
        expect.stringContaining('std.SecureMap'),
      ]),
    )
  })

  it('fails closed on missing lockfiles, missing commits, and later-entry commit drift without hiding errors', () => {
    const missingFiles = makeFixture({ 'mise.lock': null, 'package.lock': null })
    expect(checkInvariants(missingFiles)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('mise.lock: missing'),
        expect.stringContaining('package.lock: missing'),
      ]),
    )

    const missingFieldsAllReported = makeFixture({
      'workspace.blood': 'Workspace {}\n',
      'mise.lock':
        '[[tools."github:anomalyco/blood"]]\n\n[[skills.blood]]\nsource = "other/repo"\ncommit = "zzz"\n',
      'package.lock':
        'Lock { deps: [LockedDep { url: "https://github.com/anomalyco/blood.git" }] }\n',
    })
    expect(checkInvariants(missingFieldsAllReported)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('workspace.blood: missing toolchain version'),
        expect.stringContaining('missing github:anomalyco/blood tool version'),
        expect.stringContaining('missing skills.blood entry for source "github:anomalyco/blood"'),
        expect.stringContaining('Blood LockedDep entry is missing commit'),
      ]),
    )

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
    expect(checkInvariants(laterEntryDrift)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('toolchain mismatch'),
        expect.stringContaining('Blood commit mismatch'),
      ]),
    )
  })
})
