import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compare, declaredBindings, exportedClasses } from './check.ts'
import { init } from './init.ts'
import { scriptEntry, wasmEntry } from './project.ts'
import { addCpuSignal } from './wasm.ts'

const source = (text: string, path = 'main.blood') => ({ path, text })

const app = source(`namespace app

@workers.binding("KV")
@derive(workers.KvBinding)
pub service Notes {
}

@workers.binding("DB")
/// Where the notes are.
@derive(workers.d1.Binding)
service Database {
}

@workers.binding("COUNTER")
@derive(workers.DurableObject, workers.Other)
pub service Counter {
}

@derive(std.Json)
pub struct Ignored {}
`)

describe('check', () => {
  it('reads the bindings that Blood declares', () => {
    expect(declaredBindings([app]).map(({ name, kind }) => [name, kind])).toEqual([
      ['KV', 'kv'],
      ['DB', 'd1'],
      ['COUNTER', 'durable-object'],
    ])
  })

  it('names what the configuration lacks, has wrong, and lists for nothing', () => {
    const classes = exportedClasses(`
import { DurableObject as DurableObjectClass, WorkflowEntrypoint as WorkflowEntrypointClass } from "cloudflare:workers";
export class Counter extends DurableObjectClass { }
export class Order extends WorkflowEntrypointClass { }
`)
    const config = {
      env: { KV: { type: 'r2' }, DB: { type: 'd1' } },
      exports: {
        Counter: { type: 'durable-object' },
        Gone: { type: 'worker' },
        default: { type: 'worker' },
      },
    }
    expect(compare(declaredBindings([app]), classes, config)).toEqual([
      'main.blood: Notes needs KV to be kv, not r2',
      'main.blood: Counter uses COUNTER, which env does not bind',
      'exports: Order is a workflow class, but is not listed as one',
      'exports: Gone is listed, but the Worker has no such class',
    ])
  })
})

describe('entries', () => {
  const manifest = (entry: string, path: string) =>
    source(`Package {\n    entry: "${entry}"\n    ld_flags: ["--allow-undefined"]\n}`, path)
  const script = source(
    'namespace app.entrypoint\n\npub fn main() {\n    workers.worker_js("./app.wasm")\n}\n',
  )

  it('finds the one Wasm entry and the one script', () => {
    const sources = [manifest('app.wb_main', 'package.blood'), script]
    expect(wasmEntry(sources)).toBe('app.wb_main')
    expect(scriptEntry(sources)).toBe('app.entrypoint.main')
    expect(scriptEntry([])).toBeUndefined()
  })

  it('asks when there is none or more than one', () => {
    expect(() => wasmEntry([script])).toThrow('--entry')
    const two = [manifest('a.wb_main', 'a/package.blood'), manifest('b.wb_main', 'b/package.blood')]
    expect(() => wasmEntry(two)).toThrow('a.wb_main, b.wb_main')
  })
})

describe('init', () => {
  it('names the package as npm allows, and refuses what is in the way', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'workers-blood-init-'))
    try {
      const made = init(join(parent, 'My Worker!'))
      const manifest: unknown = JSON.parse(await readFile(join(made, 'package.json'), 'utf8'))
      expect(manifest).toHaveProperty('name', 'my-worker')
      expect(() => init(made)).toThrow('not empty')
      expect(() => init(join(made, 'package.json'))).toThrow('Not a directory')
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })
})

describe('addCpuSignal', () => {
  // (module (memory (export "memory") 1) (global (mut i32) (i32.const 9)))
  const module = Uint8Array.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 5, 3, 1, 0, 1, 6, 6, 1, 0x7f, 1, 0x41, 9, 0x0b, 7, 10, 1, 6,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 2, 0,
  ])

  it('exports a global that holds address 0, once', () => {
    const edited = addCpuSignal(module)
    const compiled = new WebAssembly.Module(Uint8Array.from(edited))
    const { exports } = new WebAssembly.Instance(compiled)
    expect(exports.__instance_signal).toBeInstanceOf(WebAssembly.Global)
    expect(exports.__instance_signal).toHaveProperty('value', 0)
    expect(exports.memory).toBeInstanceOf(WebAssembly.Memory)
    expect(addCpuSignal(edited)).toBe(edited)
  })

  it('counts imported globals', () => {
    // The same module with (import "m" "g" (global i32)) in front.
    const imports = [2, 8, 1, 1, 0x6d, 1, 0x67, 3, 0x7f, 0]
    const importing = Uint8Array.from([...module.subarray(0, 8), ...imports, ...module.subarray(8)])
    const compiled = new WebAssembly.Module(Uint8Array.from(addCpuSignal(importing)))
    const { exports } = new WebAssembly.Instance(compiled, { m: { g: 7 } })
    expect(exports.__instance_signal).toHaveProperty('value', 0)
  })
})
