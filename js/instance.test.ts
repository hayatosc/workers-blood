import { describe, expect, it } from 'vitest'
import { InstancePool, isWasmFunction } from './instance.ts'

// (module (import "env" "host" (func)) (memory (export "memory") 1)
//   (func (export "call") call 0))
const bytes = Uint8Array.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 12, 1, 3, 0x65, 0x6e, 0x76, 4, 0x68,
  0x6f, 0x73, 0x74, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 7, 17, 2, 6, 0x6d, 0x65, 0x6d, 0x6f, 0x72,
  0x79, 2, 0, 4, 0x63, 0x61, 0x6c, 0x6c, 0, 1, 10, 6, 1, 4, 0, 0x10, 0, 0x0b,
])

function setup() {
  const pool = InstancePool.of(new WebAssembly.Module(bytes))
  const called: string[] = []
  const run = <T>(name: string, use: (exports: WebAssembly.Exports) => Promise<T>) =>
    pool.run({ direct: { host: () => called.push(name) }, suspending: {} }, use)
  return { called, run }
}

const same = (exports: WebAssembly.Exports) => Promise.resolve(exports)

const call = ({ call: host }: WebAssembly.Exports) => {
  if (isWasmFunction(host)) host()
}

describe('InstancePool', () => {
  it('reuses an instance, whose calls reach the event that runs', async () => {
    const { called, run } = setup()
    const first = await run('first', same)
    const second = await run('second', (exports) => {
      call(exports)
      return same(exports)
    })
    expect(second).toBe(first)
    expect(called).toEqual(['second'])
    expect(() => call(first)).toThrow('No event is running')
  })

  it('drops the instance of an event that threw', async () => {
    const { run } = setup()
    const first = await run('first', same)
    await expect(run('broken', () => Promise.reject(new Error('trap')))).rejects.toThrow('trap')
    expect(await run('next', same)).not.toBe(first)
  })

  it('gives each of two events that overlap its own', async () => {
    const { run } = setup()
    const wait = Promise.withResolvers<undefined>()
    const slow = run('slow', async (exports) => {
      await wait.promise
      return exports
    })
    const fast = await run('fast', same)
    wait.resolve(undefined)
    expect(await slow).not.toBe(fast)
  })
})
