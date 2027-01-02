import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { check } from './check.ts'
import { scriptEntry, wasmEntry, type Source } from './project.ts'
import { addCpuSignal } from './wasm.ts'

export interface BuildOptions {
  /** The function that the Wasm module starts from. Found in the manifests if left out. */
  readonly entry?: string
  /** The `main` that writes `worker.mjs`. Found in the sources if left out. */
  readonly script?: string
  readonly out: string
  readonly optimize: boolean
  /** What `cloudflare.config.ts` is evaluated with. */
  readonly mode: string
}

/** What Blood's Wasm uses. `--all-features` would also turn on encodings that V8 can't read yet. */
const features = [
  'bulk-memory',
  'extended-const',
  'multivalue',
  'mutable-globals',
  'nontrapping-float-to-int',
  'reference-types',
  'sign-ext',
  'simd',
  'tail-call',
].map((feature) => `--enable-${feature}`)

/** A command that the CLI brings along, as the Node.js script behind it. */
function tool(name: string, script: string): string {
  return join(dirname(createRequire(import.meta.url).resolve(`${name}/package.json`)), script)
}

function size(path: string): string {
  const bytes = readFileSync(path)
  const [whole, gzipped] = [bytes, gzipSync(bytes)].map(({ length }) => (length / 1000).toFixed(1))
  return `${path}  ${whole} kB, ${gzipped} kB gzipped`
}

/** Writes `worker.mjs` beside the Wasm module, in a project that generates it. */
function generate(root: string, sources: readonly Source[], options: BuildOptions) {
  const script = options.script ?? scriptEntry(sources)
  if (!script) return undefined
  const path = join(dirname(resolve(root, options.out)), 'worker.mjs')
  mkdirSync(dirname(path), { recursive: true })
  execFileSync('blood', ['run', script], { cwd: root, stdio: 'inherit' })
  if (!existsSync(path)) throw new Error(`${script} did not write ${path}`)
  return path
}

/** Compares the project with `cloudflare.config.ts`, without building the Wasm module. */
export async function checkProject(
  root: string,
  sources: readonly Source[],
  options: BuildOptions,
): Promise<string | undefined> {
  const script = generate(root, sources, options)
  await check(root, sources, script && readFileSync(script, 'utf8'), options.mode)
  return script
}

/** Builds the Wasm module and, in a project that generates one, `worker.mjs` beside it. */
export async function build(
  root: string,
  sources: readonly Source[],
  options: BuildOptions,
): Promise<void> {
  const run = (command: string, ...args: string[]) =>
    void execFileSync(command, args, { cwd: root, stdio: 'inherit' })
  const entry = options.entry ?? wasmEntry(sources)
  const wasm = resolve(root, options.out)
  mkdirSync(dirname(wasm), { recursive: true })
  const target = ['--target', 'wasm32-unknown-unknown', '--emit', 'cdylib']
  run('blood', 'build', entry, ...target, '-o', wasm)
  const script = await checkProject(root, sources, options)
  if (options.optimize) {
    run(process.execPath, tool('binaryen', 'bin/wasm-opt'), '-Oz', ...features, wasm, '-o', wasm)
    const esbuild = [tool('esbuild', 'bin/esbuild'), '--minify', '--format=esm']
    const replace = ['--allow-overwrite', `--outfile=${script}`, '--log-level=warning']
    if (script) run(process.execPath, ...esbuild, script, ...replace)
  }
  writeFileSync(wasm, addCpuSignal(readFileSync(wasm)))
  console.log(size(wasm))
  if (script) console.log(size(script))
}
