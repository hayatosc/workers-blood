import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

  it('passes on a minimal valid fixture (including multiline refinements and no-underscore bounds)', () => {
    const root = makeFixture({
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
        'pub type StatusCode = u16\n    where self >= 100u16 && self <= 599u16',
        'pub type KvTtl = u64\n    where self >= 60u64 && self <= 9007199254740991u64',
        'pub type QueueDelay = u64 where self <= QUEUE_MAX_DELAY_SEC',
        'pub struct KvKey {}',
        'pub struct R2Key {}',
        'pub struct Headers {',
        '    priv items: std.SecureMap<str, Vec<str>>',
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

  it('reports missing or unreadable paths without throwing', () => {
    const root = makeFixture({ 'pkg/workers/package.blood': null })
    mkdirSync(join(root, 'pkg/workers/package.blood'), { recursive: true })
    expect(checkInvariants(root)).toEqual([
      expect.stringContaining('pkg/workers/package.blood: unreadable'),
    ])
  })

  it('handles single-line and multiline top-level caps/deps and isolates test_deps', () => {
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

    const nestedCaps = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
        '    caps: [.Clock]',
        '    test_deps: [',
        '        Dep { name: "verify", source: .Blood, caps: [] }',
        '    ]',
        '    ffi: Ffi { symbols: ["wb_*"] }',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(nestedCaps)).toEqual([expect.stringContaining('top-level caps: []')])
  })

  it('handles nested blocks inside top-level ffi: Ffi { ... } and rejects missing symbols', () => {
    const ok = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
        '    caps: []',
        '    ffi: Ffi {',
        '        common: Link { ld_flags: [] }',
        '        symbols: ["wb_*"]',
        '    }',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(ok)).toEqual([])

    const bad = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
        '    caps: []',
        '    ffi: Ffi {}',
        '    // symbols: ["wb_*"]',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(bad)).toEqual([expect.stringContaining('ffi: Ffi { symbols:')])
  })

  it('rejects --allow-undefined even after quoted brackets, while ignoring comments and root .blood/', () => {
    const bad = makeFixture({
      'pkg/d1/package.blood':
        'Package {\n    ffi: Ffi { common: Link { ld_flags: ["-Wl,foo]", "--allow-undefined"] } }\n}\n',
    })
    expect(checkInvariants(bad)).toEqual([expect.stringContaining('pkg/d1/package.blood')])

    const ok = makeFixture({
      'pkg/d1/package.blood': '/// never add --allow-undefined here\nPackage { name: "d1" }\n',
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

  it('fails closed on missing lockfiles, missing version/commit fields, and toolchain/commit drift', () => {
    const missingFiles = makeFixture({ 'mise.lock': null, 'package.lock': null })
    expect(checkInvariants(missingFiles)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('mise.lock: missing'),
        expect.stringContaining('package.lock: missing'),
      ]),
    )

    const missingFields = makeFixture({
      'mise.lock':
        '[[tools."github:anomalyco/blood"]]\n\n[[skills.blood]]\nsource = "other/repo"\ncommit = "zzz"\n',
      'package.lock': 'Lock { deps: [] }\n',
    })
    expect(checkInvariants(missingFields)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('missing github:anomalyco/blood tool version'),
        expect.stringContaining('missing skills.blood entry for source "github:anomalyco/blood"'),
      ]),
    )

    const missingBloodDeps = makeFixture({
      'package.lock': 'Lock { deps: [] }\n',
    })
    expect(checkInvariants(missingBloodDeps)).toEqual([
      expect.stringContaining('no github.com/anomalyco/blood.git dependency commits found'),
    ])

    const drift = makeFixture({
      'workspace.blood': 'Workspace {\n    toolchain: "0.0.30"\n}\n',
      'package.lock':
        'Lock { deps: [LockedDep { url: "https://github.com/anomalyco/blood.git" commit: "def456" }] }\n',
    })
    expect(checkInvariants(drift)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('toolchain mismatch'),
        expect.stringContaining('Blood commit mismatch'),
      ]),
    )
  })
})
