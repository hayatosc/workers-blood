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

  it('passes on a minimal valid fixture (even when Headers lives outside http.blood)', () => {
    expect(checkInvariants(makeFixture())).toEqual([])
  })

  it('rejects a root package.blood beside workspace.blood', () => {
    const root = makeFixture({ 'package.blood': 'Package { name: "root" }\n' })
    expect(checkInvariants(root)).toEqual([expect.stringContaining('root package.blood')])
  })

  it('reports missing pkg/workers/package.blood without throwing', () => {
    const root = makeFixture({ 'pkg/workers/package.blood': null })
    expect(checkInvariants(root)).toEqual([
      expect.stringContaining('pkg/workers/package.blood: missing'),
    ])
  })

  it('rejects non-empty top-level caps even when test_deps contains caps: []', () => {
    const root = makeFixture({
      'pkg/workers/package.blood': [
        'Package {',
        '    name: "workers"',
        '    caps: [.Clock]',
        '    test_deps: [',
        '        Dep { name: "verify", source: .Blood, caps: [] }',
        '    ]',
        '    ffi: Ffi {',
        '        symbols: ["wb_*"]',
        '    }',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(root)).toEqual([expect.stringContaining('top-level caps: []')])
  })

  it('handles nested blocks inside ffi: Ffi { ... } and rejects missing symbols', () => {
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
        '    deps: [Dep { name: "x" }]',
        '    ffi: Ffi {}',
        '    // symbols: ["wb_*"]',
        '}',
        '',
      ].join('\n'),
    })
    expect(checkInvariants(bad)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('zero external runtime dependencies'),
        expect.stringContaining('ffi: Ffi { symbols: ["wb_*"] }'),
      ]),
    )
  })

  it('rejects --allow-undefined in library manifests but ignores comments and .blood/', () => {
    const bad = makeFixture({
      'pkg/d1/package.blood':
        'Package {\n    ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] } }\n}\n',
    })
    expect(checkInvariants(bad)).toEqual([expect.stringContaining('pkg/d1/package.blood')])

    const ok = makeFixture({
      'pkg/d1/package.blood': '/// never add --allow-undefined here\nPackage { name: "d1" }\n',
      '.blood/deps/foo/package.blood':
        'Package { ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] } } }\n',
    })
    expect(checkInvariants(ok)).toEqual([])
  })

  it('rejects main() inside pkg/workers/src', () => {
    const root = makeFixture({
      'pkg/workers/src/bad.blood': 'pub fn main() {}\n',
    })
    expect(checkInvariants(root)).toEqual([expect.stringContaining('do not define main()')])
  })

  it('rejects removed linear structs (core and http), weakened refinement bound, or non-SecureMap Headers', () => {
    const root = makeFixture({
      'pkg/workers/src/core.blood': [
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
    const errors = checkInvariants(root)
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('RpcReply'),
        expect.stringContaining('SseWriter'),
        expect.stringContaining('KvTtl'),
        expect.stringContaining('std.SecureMap'),
      ]),
    )
  })

  it('fails closed on missing lockfiles, missing fields, and toolchain/commit drift', () => {
    const missing = makeFixture({ 'mise.lock': null, 'package.lock': null })
    expect(checkInvariants(missing)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('mise.lock is missing'),
        expect.stringContaining('package.lock is missing'),
      ]),
    )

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
