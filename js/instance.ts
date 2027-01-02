type HostFunction = (...args: never[]) => unknown

/** The functions of one event that Blood can import, by name. */
export interface HostImports {
  readonly direct: Record<string, HostFunction>
  /** These suspend the Wasm stack until their promise settles. */
  readonly suspending: Record<string, (...args: never[]) => Promise<unknown>>
}

export function isWasmFunction(
  value: WebAssembly.ExportValue | undefined,
): value is (...args: number[]) => void {
  return typeof value === 'function'
}

/**
 * The cell in which the runtime notes that the CPU limit is near, in a module that exports its
 * address as `__instance_signal`. `workers-blood build` adds that export.
 */
export function cpuSignal({ __instance_signal, memory }: WebAssembly.Exports) {
  if (!(__instance_signal instanceof WebAssembly.Global)) return undefined
  if (!(memory instanceof WebAssembly.Memory)) return undefined
  return new Uint32Array(memory.buffer, Number(__instance_signal.value), 1)
}

interface Instance {
  readonly exports: WebAssembly.Exports
  /** The event that runs now. Its imports are out of reach before and after. */
  current: HostImports | undefined
}

/** How many idle instances one module keeps in one isolate. */
const MAX_IDLE = 16
/** What those may hold together. Linear memory never shrinks, and an isolate has 128 MB in all. */
const MAX_IDLE_MEMORY = 32 * 1024 * 1024

const memoryBytes = ({ exports: { memory } }: Instance) =>
  memory instanceof WebAssembly.Memory ? memory.buffer.byteLength : Infinity

/**
 * Hands each event a Wasm instance that no other event uses, and keeps finished ones for the next.
 * Blood has no mutable globals, so an event can't tell a used instance from a fresh one. An
 * instance whose event threw is dropped: its stack was cut off and its heap may not be sound.
 */
export class InstancePool {
  private static readonly pools = new WeakMap<WebAssembly.Module, InstancePool>()
  private readonly idle: Instance[] = []
  private readonly module: WebAssembly.Module
  private readonly names: string[]

  private constructor(module: WebAssembly.Module) {
    this.module = module
    this.names = WebAssembly.Module.imports(module)
      .filter((item) => item.module === 'env' && item.kind === 'function')
      .map((item) => item.name)
  }

  static of(module: WebAssembly.Module): InstancePool {
    let pool = InstancePool.pools.get(module)
    if (!pool) InstancePool.pools.set(module, (pool = new InstancePool(module)))
    return pool
  }

  async run<T>(
    imports: HostImports,
    use: (exports: WebAssembly.Exports) => Promise<T>,
  ): Promise<T> {
    const instance = this.idle.pop() ?? (await this.create(imports))
    try {
      instance.current = imports
      cpuSignal(instance.exports)?.fill(0)
      const result = await use(instance.exports)
      this.keep(instance)
      return result
    } finally {
      instance.current = undefined
    }
  }

  private keep(instance: Instance) {
    if (this.idle.length >= MAX_IDLE) return
    const held = this.idle.reduce((sum, item) => sum + memoryBytes(item), memoryBytes(instance))
    if (held <= MAX_IDLE_MEMORY) this.idle.push(instance)
  }

  private async create(imports: HostImports): Promise<Instance> {
    const slot: { current: HostImports | undefined } = { current: undefined }
    const running = () => {
      if (!slot.current) throw new Error('No event is running')
      return slot.current
    }
    const env: Record<string, WebAssembly.JspiImportValue> = {}
    for (const name of this.names) {
      if (Object.hasOwn(imports.suspending, name)) {
        const wait = (...args: never[]) => running().suspending[name](...args)
        env[name] = new WebAssembly.Suspending(wait)
      } else if (Object.hasOwn(imports.direct, name))
        env[name] = (...args: never[]) => running().direct[name](...args)
    }
    const { exports } = await WebAssembly.instantiate(this.module, { env })
    slot.current = imports
    if (isWasmFunction(exports.__wasm_call_ctors)) exports.__wasm_call_ctors()
    return Object.assign(slot, { exports })
  }
}
