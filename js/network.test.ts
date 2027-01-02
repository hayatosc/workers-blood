import { execFileSync, spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as httpServer } from 'node:http'
import { connect as connectH2, createServer as h2Server } from 'node:http2'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { buffer } from 'node:stream/consumers'
import { createSecureContext, createServer as tlsServer, TLSSocket } from 'node:tls'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { bridgeBloodPath, extractEmbeddedJs, repoRoot } from '../scripts/gen-bridge.ts'

const servers: Server[] = []
const received: string[] = []
let databaseConnections = 0
let databaseClosed = 0
let silentUrl = ''
let base: string
let h2Port: number
let udpPort: number
let stop: (() => Promise<void>) | undefined

async function listen(server: Server): Promise<string> {
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Missing listener address')
  return `127.0.0.1:${addr.port}`
}

function echo(socket: Socket): void {
  socket.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ECONNRESET') throw err
  })
  socket.once('data', (bytes: Buffer) => {
    received.push(bytes.toString())
    socket.end(bytes)
  })
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workers-network-'))
  stop = () => {
    rmSync(dir, { recursive: true, force: true })
    return Promise.resolve()
  }
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir, stdio: 'pipe' },
  )
  const credentials = {
    key: readFileSync(join(dir, 'key.pem')),
    cert: readFileSync(join(dir, 'cert.pem')),
  }
  const secureContext = createSecureContext(credentials)
  const plain = await listen(createServer({ allowHalfOpen: true }, echo))
  const h2 = await listen(
    h2Server((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        response.writeEarlyHints({ link: '</echo>; rel=preload' })
        response.end(Buffer.concat(chunks))
      })
    }),
  )
  const database = await listen(
    createServer((socket) => {
      databaseConnections++
      socket.on('close', () => {
        databaseClosed++
      })
      socket.resume()
    }),
  )
  const tls = await listen(tlsServer(credentials, echo))
  const upgrade = await listen(
    createServer((socket) => {
      socket.once('data', (bytes: Buffer) => {
        if (bytes.toString() !== 'STARTTLS') {
          socket.destroy()
          return
        }
        socket.write('READY')
        echo(new TLSSocket(socket, { isServer: true, secureContext }))
      })
    }),
  )
  const redirect = await listen(
    httpServer((req, res) => {
      if (req.url === '/start') res.writeHead(302, 'Moved locally', { location: '/finish' }).end()
      else if (req.url === '/upload') {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => res.end(Buffer.concat(chunks)))
      } else if (req.url !== '/silent') res.end(req.url)
    }),
  )
  silentUrl = `http://${redirect}/silent`
  const bridge = extractEmbeddedJs(readFileSync(bridgeBloodPath, 'utf8'))
  writeFileSync(
    join(dir, 'entry.mjs'),
    `${bridge}\nimport app from './app.wasm'; export default createWorker(app);`,
  )
  copyFileSync(inject('wasm')['http-host'], join(dir, 'app.wasm'))
  writeFileSync(
    join(dir, 'network.capnp'),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "app", worker = (compatibilityDate = "2026-09-23", compatibilityFlags = ["udp_ingress"],
      modules = [(name = "entry.mjs", esModule = embed "entry.mjs"), (name = "app.wasm", wasm = embed "app.wasm")],
      bindings = [(name = "ECHO_ADDRESS", text = "${plain}"), (name = "TLS_ADDRESS", text = "${tls}"),
        (name = "STARTTLS_ADDRESS", text = "${upgrade}"), (name = "REDIRECT_URL", text = "http://${redirect}/start"),
        (name = "UPLOAD_URL", text = "http://${redirect}/upload"),
        (name = "H2_ADDRESS", text = "${h2}"),
        (name = "HYPERDRIVE", hyperdrive = (designator = "database", database = "tasks",
          user = "demo", password = "test-value", scheme = "postgres"))]
    )),
    (name = "database", external = (address = "${database}", tcp = ())),
    (name = "internet", network = (allow = ["local"], tlsOptions = (trustedCertificates = [embed "cert.pem"])))
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:0", http = (), service = "app"),
    (name = "h2", address = "127.0.0.1:0", tcp = (), service = "app"),
    (name = "udp", address = "127.0.0.1:0", udp = (idleTimeoutMs = 500), service = "app")
  ]);`,
  )
  const child = spawn(
    join(repoRoot, 'node_modules/.bin/workerd'),
    ['serve', 'network.capnp', '--control-fd=1'],
    { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const exit = once(child, 'exit')
  stop = async () => {
    child.kill()
    await exit
    rmSync(dir, { recursive: true, force: true })
  }
  for await (const line of createInterface({ input: child.stdout })) {
    const event: unknown = JSON.parse(line)
    if (
      !event ||
      typeof event !== 'object' ||
      !('socket' in event) ||
      !('port' in event) ||
      typeof event.port !== 'number'
    )
      continue
    if (event.socket === 'http') base = `http://127.0.0.1:${event.port}`
    if (event.socket === 'h2') h2Port = event.port
    if (event.socket === 'udp') udpPort = event.port
    if (base && h2Port && udpPort) return
  }
  throw new Error('workerd did not start its listeners')
}, 15000)

afterAll(async () => {
  await stop?.()
  for (const server of servers) server.close()
})

describe('generated bridge on local workerd', () => {
  it('handles interim HEADERS and window updates on outbound HTTP/2 over a Workers socket', async () => {
    const result = await fetch(`${base}/service-socket?outbound`)
    expect(result.status).toBe(200)
    expect(result.headers.get('x-hints')).toBe('2')
    const streams: unknown = await result.json()
    expect(streams).toHaveLength(2)
    expect(streams).toEqual(expect.arrayContaining([1, 3]))
  })

  it('receives HTTP/2 DATA before ending the request and returns flow control credit', async () => {
    const session = connectH2(`http://127.0.0.1:${h2Port}`)
    try {
      await once(session, 'connect')
      const stream = session.request({ ':method': 'POST', ':path': '/duplex' })
      const prefix = Buffer.from('first/茶')
      const tail = Buffer.alloc(196608, 0xab)
      let length: string | string[] | undefined
      stream.once('trailers', (headers) => {
        length = headers['x-length']
      })
      const first = once(stream, 'data', { signal: AbortSignal.timeout(3000) })
      stream.write(prefix)
      expect((await first)[0]).toEqual(prefix)
      expect(stream.writableEnded).toBe(false)
      const remaining = buffer(stream)
      stream.end(tail)
      expect((await remaining).equals(tail)).toBe(true)
      expect(length).toBe(String(prefix.length + tail.length))
    } finally {
      session.destroy()
    }
  })

  it('multiplexes HTTP/2 streams with trailers across flow control windows on TCP ingress', async () => {
    const session = connectH2(`http://127.0.0.1:${h2Port}`)
    try {
      await once(session, 'connect')
      const bodies = [
        Buffer.alloc(0),
        Buffer.from('茶🍵'),
        Buffer.alloc(196608, 0xab),
        Buffer.alloc(90000, 0xff),
      ]
      await Promise.all(
        bodies.map(async (body, index) => {
          const stream = session.request({ ':path': `/echo/${index}`, ':method': 'POST' })
          let status: number | undefined
          let worker: string | string[] | undefined
          let length: string | string[] | undefined
          stream.once('response', (headers) => {
            status = headers[':status']
            worker = headers['x-worker']
          })
          stream.once('trailers', (headers) => {
            length = headers['x-length']
          })
          const reply = buffer(stream)
          stream.end(body)
          expect((await reply).equals(body)).toBe(true)
          expect(status).toBe(200)
          expect(worker).toBe('blood')
          expect(length).toBe(String(body.length))
        }),
      )
      const closed = once(session, 'close')
      session.close()
      await closed
    } finally {
      session.destroy()
    }
  })

  it('echoes binary and empty datagrams through a local UDP listener', async () => {
    const client = createSocket('udp4')
    const packets = [Uint8Array.of(0, 255, 1), new Uint8Array(), Uint8Array.of(2, 0)]
    const replies: Uint8Array[] = []
    client.on('message', (packet) => replies.push(new Uint8Array(packet)))
    try {
      for (const packet of packets) client.send(packet, udpPort, '127.0.0.1')
      await expect.poll(() => replies).toHaveLength(packets.length)
      expect(replies).toEqual(packets)
    } finally {
      client.close()
    }
  })

  it('opens and closes one local Hyperdrive socket per readiness check', async () => {
    const url = `${base}/hyperdrive`
    expect((await fetch(url, { method: 'POST' })).status).toBe(405)
    expect(databaseConnections).toBe(0)
    const response = await fetch(url)
    expect(response.status).toBe(204)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.body).toBeNull()
    await expect.poll(() => databaseClosed).toBe(1)
    expect(databaseConnections).toBe(1)
  })

  it.each([
    ['controller', ['AbortError: changed my mind', true, false]],
    ['timeout', ['TimeoutError: the operation timed out', false, false]],
  ])('gives up on a fetch when the %s aborts it', async (mode, outcome) => {
    const response = await fetch(
      `${base}/abandoned?mode=${mode}&target=${encodeURIComponent(silentUrl)}`,
    )
    expect(await response.json()).toEqual(outcome)
  })

  it('refuses an unknown way to give up', async () => {
    const target = encodeURIComponent(silentUrl)
    expect((await fetch(`${base}/abandoned?mode=later&target=${target}`)).status).toBe(400)
  })

  it('carries std.sys.Net, by name and by half', async () => {
    const response = await fetch(`${base}/std-socket`)
    expect(await response.text()).toBe('8 std ping')
  })

  it.each(['plain', 'tls', 'starttls', 'close-write', 'framed'])(
    'exchanges data over %s',
    async (mode) => {
      const response = await fetch(`${base}/socket?mode=${mode}`)
      expect(await response.text()).toBe('ping')
    },
  )
  it('can send after closing the read half', async () => {
    const before = received.length
    const response = await fetch(`${base}/socket?mode=close-read`)
    expect(response.status).toBe(204)
    await expect.poll(() => received.length).toBe(before + 1)
    expect(received.at(-1)).toBe('ping')
  })
  it('interrupts a pending read at its deadline', async () => {
    const deadline = Date.now() + 200
    const response = await fetch(`${base}/socket?deadline=${deadline}`)
    expect(await response.text()).toBe('timeout')
    expect(response.status).toBe(408)
    expect(Date.now()).toBeGreaterThanOrEqual(deadline)
  })
  it('streams generated Blood chunks into a real outbound POST', async () => {
    const response = await fetch(`${base}/upload`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(
      `begin:${Array.from({ length: 32 }, (_, i) => `${i},`).join('')}:end`,
    )
  })

  it('fails the real outbound POST if generation stops with an error', async () => {
    const response = await fetch(`${base}/upload?fail=1`)
    expect(response.status).toBe(500)
    expect(await response.text()).toContain('upstream error')
  })

  it('follows, returns or rejects an actual upstream redirect', async () => {
    const url = `${base}/redirect`
    const send = (mode: string) => fetch(`${url}?mode=${mode}`, { redirect: 'manual' })
    const followed = await send('follow')
    expect(await followed.text()).toBe('/finish')
    const manual = await send('manual')
    expect(manual.status).toBe(302)
    expect(manual.statusText).toBe('Moved locally')
    expect(manual.headers.get('location')).toBe('/finish')
    expect((await send('error')).status).toBe(500)
  })
})
