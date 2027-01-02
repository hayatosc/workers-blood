import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface Source {
  readonly path: string
  readonly text: string
}

const skipped = new Set([
  'node_modules',
  '.git',
  '.wrangler',
  '.cloudflare',
  '.blood',
  'build',
  'dist',
])

/** Directories that hold no source of the project itself. */
export function isSkipped(name: string): boolean {
  return skipped.has(name)
}

/** Every `.blood` file of the project. */
export async function readSources(root: string): Promise<Source[]> {
  const entries = await readdir(root, { withFileTypes: true })
  const found = await Promise.all(
    entries.map(async (entry) => {
      const path = join(root, entry.name)
      if (entry.isDirectory()) return isSkipped(entry.name) ? [] : readSources(path)
      if (!entry.name.endsWith('.blood')) return []
      return [{ path, text: await readFile(path, 'utf8') }]
    }),
  )
  return found.flat()
}

function atMostOne(kind: string, flag: string, names: string[]): string | undefined {
  if (names.length > 1)
    throw new Error(`More than one ${kind}: ${names.join(', ')}. Choose with ${flag}.`)
  return names[0]
}

/** The `entry` of the one manifest that links against the host functions of a Worker. */
export function wasmEntry(sources: readonly Source[]): string {
  const names = sources.flatMap(({ path, text }) => {
    if (!path.endsWith('package.blood') || !text.includes('--allow-undefined')) return []
    const entry = /^\s*entry:\s*"([^"]+)"/m.exec(text)?.[1]
    return entry ? [entry] : []
  })
  const entry = atMostOne('Wasm entry', '--entry', names)
  if (!entry) throw new Error('No Wasm entry found. Name it with --entry.')
  return entry
}

/** The native `main` that writes `worker.mjs`, in a project without a JavaScript entry of its own. */
export function scriptEntry(sources: readonly Source[]): string | undefined {
  const names = sources.flatMap(({ text }) => {
    const namespace = /^namespace\s+([\w.]+)/m.exec(text)?.[1]
    const writes = /\bworkers\.(worker_js|module_js)\(/.test(text)
    return namespace && writes && /^pub fn main\(/m.test(text) ? [`${namespace}.main`] : []
  })
  return atMostOne('JavaScript entry', '--script', names)
}
