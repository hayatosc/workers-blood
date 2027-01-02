import { describe, expect, it } from 'vitest'
import { decodeTrap, formatTrap, type BloodTrapExports } from './trap.ts'

function makeTrapExports({
  kind,
  exprId,
  fnName,
}: {
  kind: number
  exprId: number
  fnName: string
}): BloodTrapExports {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const view = new DataView(memory.buffer)
  const trapPtr = 64
  const fnPtr = 128
  const fnBytes = new TextEncoder().encode(fnName)
  new Uint8Array(memory.buffer, fnPtr, fnBytes.byteLength).set(fnBytes)

  view.setUint32(trapPtr, kind, true)
  view.setUint32(trapPtr + 4, exprId, true)
  view.setUint32(trapPtr + 8, fnBytes.byteLength > 0 ? fnPtr : 0, true)
  view.setUint32(trapPtr + 12, fnBytes.byteLength, true)

  return {
    memory,
    __blood_last_trap_ptr: () => trapPtr,
  }
}

describe('Blood wasm32 trap decoder', () => {
  it('returns null when trap export or memory is missing', () => {
    expect(decodeTrap(null)).toBeNull()
    expect(decodeTrap({})).toBeNull()
  })

  it('decodes trap kind, exprId, and function name', () => {
    const exports = makeTrapExports({ kind: 3, exprId: 42, fnName: 'hello_kv.handle' })
    expect(decodeTrap(exports)).toEqual({
      kind: 3,
      exprId: 42,
      fnWord: 128,
      fnLen: 'hello_kv.handle'.length,
      fn: 'hello_kv.handle',
    })
    expect(formatTrap(exports, new Error('raw')).message).toBe(
      'Blood Wasm trap kind=3 expr=42 in hello_kv.handle',
    )
  })

  it('keeps the original failure when the diagnostic export traps', () => {
    const exports = makeTrapExports({ kind: 1, exprId: 2, fnName: 'worker.handle' })
    exports.__blood_last_trap_ptr = () => {
      throw new WebAssembly.RuntimeError('diagnostics unavailable')
    }
    const failure = new WebAssembly.RuntimeError('unreachable')
    expect(formatTrap(exports, failure)).toBe(failure)
  })

  it('falls back to original error when trap struct is zeroed', () => {
    const exports = makeTrapExports({ kind: 0, exprId: 0, fnName: '' })
    const raw = new Error('unreachable')
    expect(formatTrap(exports, raw)).toBe(raw)
  })
})
