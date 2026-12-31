import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  bridgeBloodPath,
  bundleBridgeJs,
  extractEmbeddedJs,
  renderBridgeBlood,
  repoRoot,
} from '../scripts/gen-bridge.ts'
import type { WorkerHandler } from './worker.ts'

interface BridgeModule {
  createWorker(wasmModule: WebAssembly.Module): WorkerHandler
}

function isBridgeModule(value: unknown): value is BridgeModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createWorker' in value &&
    typeof value.createWorker === 'function'
  )
}

describe('embedded JSPI bridge in pkg/workers/src/bridge.blood', () => {
  it('stays byte-for-byte in sync with bun build js/worker.ts', () => {
    const actual = readFileSync(bridgeBloodPath, 'utf8')
    const expected = renderBridgeBlood(bundleBridgeJs())
    expect(actual).toBe(expected)
  })

  it('executes real hello-kv Wasm directly from the embedded ESM source', async () => {
    const bloodSource = readFileSync(bridgeBloodPath, 'utf8')
    const embeddedJs = extractEmbeddedJs(bloodSource)
    const dataUrl = `data:text/javascript;base64,${Buffer.from(embeddedJs, 'utf8').toString('base64')}`
    const loaded: unknown = await import(dataUrl)
    if (!isBridgeModule(loaded)) {
      throw new Error('embedded bridge module does not export createWorker')
    }

    const wasmBytes = readFileSync(resolve(repoRoot, 'examples/hello-kv/dist/app.wasm'))
    const wasmMod = await WebAssembly.compile(wasmBytes)
    const worker = loaded.createWorker(wasmMod)

    const res = await worker.fetch(new Request('http://example.com/health'), {})
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })
})
