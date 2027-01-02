/** Small edits to a Wasm binary that the linker has no flag for. */

const GLOBAL_SECTION = 6
const EXPORT_SECTION = 7
const SIGNAL = '__instance_signal'

interface Section {
  readonly id: number
  readonly body: Uint8Array
}

function readU32(bytes: Uint8Array, at: number): [value: number, next: number] {
  let value = 0
  for (let shift = 0; shift < 35; shift += 7) {
    const byte = bytes[at++]
    if (byte === undefined) throw new Error('Truncated Wasm module')
    value += (byte & 0x7f) * 2 ** shift
    if (byte < 0x80) return [value, at]
  }
  throw new Error('Invalid Wasm integer')
}

function u32(value: number): number[] {
  const bytes: number[] = []
  do {
    const rest = Math.floor(value / 128)
    bytes.push((value % 128) | (rest ? 0x80 : 0))
    value = rest
  } while (value)
  return bytes
}

function sections(module: Uint8Array): Section[] {
  const found: Section[] = []
  for (let at = 8; at < module.length;) {
    const [size, start] = readU32(module, at + 1)
    found.push({ id: module[at] ?? 0, body: module.subarray(start, start + size) })
    at = start + size
  }
  return found
}

/** Appends one entry to a section that is a count followed by its entries. */
function append({ id, body }: Section, entry: number[]): Section {
  const [count, start] = readU32(body, 0)
  return { id, body: Uint8Array.from([...u32(count + 1), ...body.subarray(start), ...entry]) }
}

/**
 * Exports the cell where the Workers runtime notes that the CPU limit is near, which
 * `workers.host.near_cpu_limit` reads. Address 0 is free in both of `wasm-ld`'s layouts: it is
 * either below all data or the last word of the stack.
 */
export function addCpuSignal(module: Uint8Array): Uint8Array {
  const compiled = new WebAssembly.Module(Uint8Array.from(module))
  if (WebAssembly.Module.exports(compiled).some(({ name }) => name === SIGNAL)) return module
  const parts = sections(module)
  const globals = parts.find(({ id }) => id === GLOBAL_SECTION)
  const exports = parts.find(({ id }) => id === EXPORT_SECTION)
  if (!globals || !exports) throw new Error('Not a module that wasm-ld linked')
  // Imported globals come first in the numbering.
  const imported = WebAssembly.Module.imports(compiled).filter(({ kind }) => kind === 'global')
  const index = imported.length + readU32(globals.body, 0)[0]
  const name = new TextEncoder().encode(SIGNAL)
  // An immutable i32 that is 0, and a global export of it.
  const edited = parts.map((part) => {
    if (part === globals) return append(part, [0x7f, 0, 0x41, 0, 0x0b])
    if (part === exports) return append(part, [...u32(name.length), ...name, 3, ...u32(index)])
    return part
  })
  return Buffer.concat([
    module.subarray(0, 8),
    ...edited.flatMap(({ id, body }) => [Uint8Array.from([id, ...u32(body.length)]), body]),
  ])
}
