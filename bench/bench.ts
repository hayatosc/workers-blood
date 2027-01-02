/** Serves the same small JSON route from Blood and from plain JavaScript on the local workerd. */
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Agent, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { gzipSync } from 'node:zlib'
import { bridgeBloodPath, extractEmbeddedJs, repoRoot } from '../scripts/gen-bridge.ts'

function count(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`${name} has to be a whole number above 0`)
  return value
}

const requests = count('REQUESTS', 5000)
const concurrency = count('CONCURRENCY', 32)

const write = (name: string, data: string | Uint8Array) => {
  writeFileSync(join(dir, name), data)
  return { bytes: Buffer.byteLength(data), gzip: gzipSync(data).length }
}

execFileSync('bun', ['run', 'build'], {
  cwd: join(repoRoot, 'examples/hello-kv'),
  stdio: ['ignore', 'ignore', 'inherit'],
})
const dir = mkdtempSync(join(tmpdir(), 'workers-blood-bench-'))
const bridge = extractEmbeddedJs(readFileSync(bridgeBloodPath, 'utf8'))
const sizes = {
  'hello-kv Wasm': write(
    'app.wasm',
    readFileSync(join(repoRoot, 'examples/hello-kv/dist/app.wasm')),
  ),
  'bridge JavaScript': write(
    'blood.mjs',
    `${bridge}\nimport app from './app.wasm'; export default createWorker(app)`,
  ),
}
write('plain.mjs', 'export default { fetch: (_, env) => Response.json({ message: env.GREETING }) }')
const worker = (name: string, modules: string) =>
  `(name = "${name}", worker = (compatibilityDate = "2026-09-23", modules = [${modules}],
    bindings = [(name = "GREETING", text = "hello")]))`
const socket = (name: string) =>
  `(name = "${name}", address = "127.0.0.1:0", http = (), service = "${name}")`
write(
  'bench.capnp',
  `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    ${worker('blood', '(name = "blood.mjs", esModule = embed "blood.mjs"), (name = "app.wasm", wasm = embed "app.wasm")')},
    ${worker('plain', '(name = "plain.mjs", esModule = embed "plain.mjs")')}
  ],
  sockets = [${socket('blood')}, ${socket('plain')}]);`,
)

const server = spawn(
  join(repoRoot, 'node_modules/.bin/workerd'),
  ['serve', 'bench.capnp', '--control-fd=1'],
  { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] },
)
const closed = once(server, 'exit')
const agent = new Agent({ keepAlive: true, maxSockets: concurrency })

function request(port: number) {
  const begun = performance.now()
  return new Promise<number>((resolve, reject) => {
    const sent = get({ port, host: '127.0.0.1', path: '/', agent, timeout: 10_000 }, (response) => {
      response.on('error', reject)
      response.resume()
      response.on('end', () => {
        if (response.statusCode === 200) resolve(performance.now() - begun)
        else reject(new Error(`Status ${response.statusCode}`))
      })
    })
    sent.on('error', reject)
    sent.on('timeout', () => sent.destroy(new Error('No answer in 10 seconds')))
  })
}

/** Runs `requests` requests, `lanes` of them at a time, and returns each one's milliseconds. */
async function run(port: number, lanes: number) {
  const times: number[] = []
  let started = 0
  const lane = async (): Promise<void> => {
    if (started === requests) return
    started++
    times.push(await request(port))
    return lane()
  }
  const begun = performance.now()
  await Promise.all(Array.from({ length: lanes }, lane))
  return { times: times.toSorted((a, b) => a - b), seconds: (performance.now() - begun) / 1000 }
}

async function measure(port: number) {
  await run(port, concurrency)
  const one = await run(port, 1)
  const many = await run(port, concurrency)
  const at = (share: number) => one.times[Math.floor(one.times.length * share)]?.toFixed(3)
  return {
    'p50 ms': at(0.5),
    'p99 ms': at(0.99),
    [`req/s, ${concurrency} at once`]: Math.round(many.times.length / many.seconds),
  }
}

function listening(line: string): [string, number] | undefined {
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    // The Workers' own output is on the same stream.
    return undefined
  }
  if (typeof event !== 'object' || !event || !('socket' in event) || !('port' in event))
    return undefined
  return [String(event.socket), Number(event.port)]
}

try {
  const ports = new Map<string, number>()
  for await (const line of createInterface({ input: server.stdout })) {
    const entry = listening(line)
    if (entry) ports.set(...entry)
    if (ports.size === 2) break
  }
  console.table(sizes)
  const [plainPort, bloodPort] = [ports.get('plain'), ports.get('blood')]
  if (!plainPort || !bloodPort) throw new Error('workerd ended before it listened')
  const plain = await measure(plainPort)
  const blood = await measure(bloodPort)
  console.table({ plain, blood })
} finally {
  agent.destroy()
  server.kill('SIGKILL')
  await closed
  rmSync(dir, { recursive: true, force: true })
}
