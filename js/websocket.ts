import { isUnsigned, decodeRequest, decodeWireText, utf8ByteLength } from './abi.ts'
import { fetchCancellation, fetchRequestInit, fetchTarget, withFetchSignal } from './fetch.ts'
import {
  isStringArray,
  cancelUnused,
  json,
  MissingBinding,
  timeoutMs,
  type Invocation,
} from './invocation.ts'
import { RpcStub } from './rpc.ts'
import type { DurableObjectStateLike } from './worker.ts'

declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket }

const encoder = new TextEncoder()
export const WEBSOCKET_MAX_PENDING_BYTES = 33_554_432
export const WEBSOCKET_MAX_PENDING_MESSAGES = 128

type Dispatch = (connection: WebSocketConnection, event: Uint8Array) => Promise<void>

function frame(tag: number, body: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + body.length)
  bytes[0] = tag
  bytes.set(body, 1)
  return bytes
}

function validCloseCode(code: unknown): code is number {
  return (
    typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= 1000 &&
    code < 5000 &&
    ![1004, 1005, 1006, 1015].includes(code)
  )
}

function messageFrame(data: string | ArrayBuffer, remaining: number) {
  if (typeof data === 'string') {
    if (data.length > remaining) return undefined
    if (data.length <= 4096) {
      const bytes = encoder.encode('\0' + data)
      return bytes.length - 1 <= remaining ? bytes : undefined
    }
    const size = utf8ByteLength(data)
    if (size > remaining) return undefined
    const bytes = new Uint8Array(size + 1)
    encoder.encodeInto(data, bytes.subarray(1))
    return bytes
  }
  if (data instanceof ArrayBuffer && data.byteLength <= remaining)
    return frame(1, new Uint8Array(data))
  return undefined
}

export function webSocketMessageFrame(data: string | ArrayBuffer): Uint8Array {
  const bytes = messageFrame(data, Number.POSITIVE_INFINITY)
  if (!bytes) throw new TypeError('Invalid WebSocket message')
  return bytes
}

function pendingMessage(data: string | ArrayBuffer, count: number, used: number) {
  if (count >= WEBSOCKET_MAX_PENDING_MESSAGES) return undefined
  return messageFrame(data, WEBSOCKET_MAX_PENDING_BYTES - used)
}

export function webSocketCloseFrame(
  socket: WebSocket,
  code: number,
  reason: string,
  wasClean: boolean,
): Uint8Array {
  if (socket.readyState === WebSocket.CLOSING && code !== 1006) {
    if (validCloseCode(code)) socket.close(code, reason)
    else socket.close()
  }
  return frame(2, json({ code, reason, was_clean: wasClean }))
}

interface SocketGroup<T = Pick<WebSocket, 'readyState' | 'send'>> {
  getWebSockets?(tag?: string): T[]
}

function groupMembers<T>(state: SocketGroup<T> | undefined, tag: unknown) {
  if (!state?.getWebSockets) throw new MissingBinding('No active Durable Object')
  if (tag !== undefined && typeof tag !== 'string') throw new TypeError('Invalid WebSocket tag')
  return tag === undefined ? state.getWebSockets() : state.getWebSockets(tag)
}

export function countOpenWebSockets(state: SocketGroup | undefined, tag: unknown) {
  let count = 0
  for (const peer of groupMembers(state, tag)) {
    if (peer.readyState === WebSocket.OPEN) count++
  }
  return count
}

/** Lists the open sockets as handles that take the same operations as the event's own socket. */
export function webSocketPeers(ctx: Invocation, tag: unknown): Uint8Array {
  const state = ctx.durable
  const peers = groupMembers(state, tag).filter((peer) => peer.readyState === WebSocket.OPEN)
  if (!state?.getTags) throw new MissingBinding('No active Durable Object')
  const tags = state.getTags.bind(state)
  return json(
    peers.map((peer) => ({
      id: ctx.save(new WebSocketConnection(peer, state)).id,
      tags: tags(peer),
      current: ctx.websocket?.holds(peer) ?? false,
    })),
  )
}

export function broadcastWebSockets(
  state: SocketGroup | undefined,
  tag: unknown,
  data: string | Uint8Array<ArrayBuffer>,
  except?: WebSocketConnection,
): Uint8Array {
  const peers = groupMembers(state, tag)
  const result = { sent: 0, skipped: 0, failed: 0 }
  for (const peer of peers) {
    if (except?.holds(peer)) continue
    if (peer.readyState !== WebSocket.OPEN) {
      result.skipped++
      continue
    }
    try {
      peer.send(data)
      result.sent++
    } catch {
      result.failed++
    }
  }
  return json(result)
}

export function hibernatingWebSocket(
  state: DurableObjectStateLike | undefined,
  headers: Headers,
  initial: Uint8Array,
  tags: unknown,
): Response {
  if (!state?.acceptWebSocket) throw new MissingBinding('No active Durable Object')
  if (!isStringArray(tags)) throw new TypeError('Invalid WebSocket tags')
  const { 0: client, 1: server } = new WebSocketPair()
  server.serializeAttachment(initial)
  state.acceptWebSocket(server, tags)
  return upgradeResponse(client, headers)
}

function upgradeResponse(client: WebSocket, headers: Headers): Response {
  const init: ResponseInit & { webSocket: WebSocket } = { status: 101, headers, webSocket: client }
  return new Response(null, init)
}

class ClientConnection {
  private readonly socket: WebSocket
  private readonly listeners = new AbortController()
  private readonly events: Uint8Array[] = []
  private pendingBytes = 0
  private ended = false
  private waiting?: PromiseWithResolvers<Uint8Array>

  constructor(socket: WebSocket) {
    this.socket = socket
  }

  accept() {
    const socket = this.socket
    const options = { signal: this.listeners.signal }
    socket.binaryType = 'arraybuffer'
    socket.addEventListener(
      'message',
      (event: MessageEvent<unknown>) => {
        const data = event.data
        if (typeof data !== 'string' && !(data instanceof ArrayBuffer)) {
          this.fail(1003)
          return
        }
        const bytes = pendingMessage(data, this.events.length, this.pendingBytes)
        if (!bytes) {
          this.fail(1013)
          return
        }
        this.push(bytes)
      },
      options,
    )
    socket.addEventListener(
      'close',
      ({ code, reason, wasClean }) => {
        this.finish(webSocketCloseFrame(socket, code, reason, wasClean))
      },
      options,
    )
    socket.addEventListener('error', () => this.fail(1011), options)
    socket.accept()
  }

  private push(bytes: Uint8Array) {
    if (this.waiting) {
      const waiter = this.waiting
      this.waiting = undefined
      waiter.resolve(bytes)
    } else {
      this.events.push(bytes)
      this.pendingBytes += bytes.length - 1
    }
  }

  private finish(bytes: Uint8Array) {
    if (this.ended) return
    this.ended = true
    this.listeners.abort()
    this.push(bytes)
  }

  private fail(code: number) {
    this.finish(Uint8Array.of(3))
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close(code)
  }

  async receive(wait: unknown): Promise<Uint8Array> {
    const timeout = timeoutMs(wait, 'WebSocket')
    if (timeout === undefined) throw new TypeError('Missing WebSocket timeout')
    if (this.waiting) throw new Error('Concurrent WebSocket receive')
    const event = this.events.shift()
    if (event) {
      this.pendingBytes -= event.length - 1
      return event
    }
    if (this.ended) throw new Error('WebSocket closed')
    const waiter = Promise.withResolvers<Uint8Array>()
    this.waiting = waiter
    const timer = timeout
      ? setTimeout(() => {
          if (this.waiting !== waiter) return
          this.waiting = undefined
          waiter.reject(new DOMException('WebSocket receive timed out', 'TimeoutError'))
        }, timeout)
      : undefined
    try {
      return await waiter.promise
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    if (this.ended || this.socket.readyState !== WebSocket.OPEN) throw new Error('WebSocket closed')
    this.socket.send(data)
  }

  close(code = 1000, reason = '') {
    this.listeners.abort()
    this.ended = true
    this.waiting?.reject(new Error('WebSocket closed'))
    this.waiting = undefined
    this.events.length = 0
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close(code, reason)
  }
}

function writeSocket(
  socket: ClientConnection | WebSocket,
  op: string,
  code: unknown,
  body: Uint8Array,
): 'sent' | 'closed' {
  const prefix = socket instanceof ClientConnection ? 'websocket.client.' : 'websocket.'
  const method = op.startsWith(prefix) ? op.slice(prefix.length) : ''
  if (method === 'text') socket.send(decodeWireText(body))
  else if (method === 'binary') socket.send(new Uint8Array(body))
  else if (method === 'close') {
    if (!validCloseCode(code) || body.length > 123) throw new TypeError('Invalid WebSocket close')
    socket.close(code, decodeWireText(body))
    return 'closed'
  } else throw new Error('Unknown WebSocket operation')
  return 'sent'
}

export class WebSocketClients {
  private clients?: Map<number, ClientConnection>
  private next = 1

  private async open(args: Record<string, unknown>, body: Uint8Array, ctx: Invocation) {
    const target = fetchTarget(ctx, args.target)
    const init = fetchRequestInit(args)
    const request = decodeRequest(body, 'strict')
    if (request.method !== 'GET' || request.body) throw new TypeError('Invalid WebSocket request')
    request.headers.set('upgrade', 'websocket')
    return withFetchSignal(fetchCancellation(ctx, args), undefined, async (signal) => {
      const response = await target.fetch(new Request(request, { ...init, signal }))
      if (!(response instanceof Response)) throw new TypeError('Invalid WebSocket response')
      const socket = response.webSocket
      if (!socket || response.status !== 101) {
        void cancelUnused(response.body)
        throw new Error('WebSocket upgrade rejected')
      }
      const connection = new ClientConnection(socket)
      try {
        connection.accept()
        signal?.throwIfAborted()
        const protocol = response.headers.get('sec-websocket-protocol')
        if (protocol !== null) websocketHeaders(request, protocol)
        const id = this.next++
        this.clients ??= new Map()
        this.clients.set(id, connection)
        return json({ id, protocol })
      } catch (error) {
        connection.close()
        throw error
      }
    })
  }

  async run(
    op: string,
    args: Record<string, unknown>,
    body: Uint8Array,
    ctx: Invocation,
  ): Promise<Uint8Array> {
    if (op === 'websocket.client.open') return this.open(args, body, ctx)
    const id = args.id
    if (typeof id !== 'number') throw new TypeError('Invalid WebSocket handle')
    const connection = this.clients?.get(id)
    if (!connection) throw new Error('Unknown WebSocket')
    if (op === 'websocket.client.receive') return connection.receive(args.timeout_ms)
    if (writeSocket(connection, op, args.code, body) === 'closed') this.clients?.delete(id)
    return new Uint8Array()
  }

  dispose() {
    if (!this.clients) return
    for (const connection of this.clients.values()) {
      try {
        connection.close()
      } catch (error) {
        console.error(error)
      }
    }
    this.clients.clear()
  }
}

export class WebSocketConnection {
  private readonly socket: WebSocket
  private state: Uint8Array | DurableObjectStateLike
  private tail = Promise.resolve()
  private pendingBytes = 0
  private pendingCount = 0
  private stopped = false

  constructor(socket: WebSocket, initial: Uint8Array | DurableObjectStateLike) {
    this.socket = socket
    this.state = initial
  }

  holds(socket: unknown): boolean {
    return this.socket === socket
  }

  accept(dispatch: Dispatch): void {
    const socket = this.socket
    socket.binaryType = 'arraybuffer'
    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (this.stopped || socket.readyState !== WebSocket.OPEN) return
      const data = event.data
      if (typeof data !== 'string' && !(data instanceof ArrayBuffer)) {
        this.stop(1003, 'Unsupported message')
        return
      }
      const bytes = pendingMessage(data, this.pendingCount, this.pendingBytes)
      if (!bytes) {
        this.stop(1013, 'Message backlog exceeded')
        return
      }
      this.pendingCount++
      this.pendingBytes += bytes.length - 1
      this.enqueue(dispatch, bytes)
    })
    socket.addEventListener('close', ({ code, reason, wasClean }) => {
      this.enqueue(dispatch, webSocketCloseFrame(socket, code, reason, wasClean))
    })
    socket.addEventListener('error', () => this.enqueue(dispatch, Uint8Array.of(3)))
    socket.accept()
  }

  private stop(code: number, reason: string): void {
    this.stopped = true
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close(code, reason)
  }

  private enqueue(dispatch: Dispatch, bytes: Uint8Array): void {
    this.tail = this.tail.then(() => this.deliver(dispatch, bytes))
  }

  private async deliver(dispatch: Dispatch, bytes: Uint8Array): Promise<void> {
    const message = bytes[0] < 2
    try {
      if (!message || !this.stopped) await dispatch(this, bytes)
    } catch (error) {
      console.error(error)
      this.stop(1011, 'WebSocket handler failed')
    } finally {
      if (message) {
        this.pendingCount--
        this.pendingBytes -= bytes.length - 1
      }
    }
  }

  run(op: string, args: Record<string, unknown>, body: Uint8Array): Uint8Array {
    if (op === 'websocket.state') {
      if (this.state instanceof Uint8Array) return this.state
      const data: unknown = this.socket.deserializeAttachment()
      if (!(data instanceof Uint8Array)) throw new TypeError('Invalid WebSocket attachment')
      return data
    }
    if (op === 'websocket.tags') {
      if (this.state instanceof Uint8Array || !this.state.getTags)
        throw new MissingBinding('No hibernating WebSocket')
      return json(this.state.getTags(this.socket))
    }
    if (op === 'websocket.autoResponseTimestamp') {
      if (this.state instanceof Uint8Array || !this.state.getWebSocketAutoResponseTimestamp)
        throw new MissingBinding('No hibernating WebSocket')
      const last = this.state.getWebSocketAutoResponseTimestamp(this.socket)
      if (last === null) return json(null)
      const ms = last.getTime()
      if (!isUnsigned(ms)) throw new TypeError('Invalid auto-response timestamp')
      return json(ms)
    }
    if (op === 'websocket.setState') {
      const state = new Uint8Array(body)
      if (this.state instanceof Uint8Array) this.state = state
      else this.socket.serializeAttachment(state)
      return new Uint8Array()
    }
    if (this.stopped || this.socket.readyState !== WebSocket.OPEN)
      throw new Error('WebSocket closed')
    if (writeSocket(this.socket, op, args.code, body) === 'closed') this.stopped = true
    return new Uint8Array()
  }
}

function isUpgrade(request: Request): boolean {
  return request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket'
}

export async function forwardWebSocket(target: unknown, request: Request): Promise<Response> {
  if (!(target instanceof RpcStub)) throw new TypeError('Invalid WebSocket target')
  if (!isUpgrade(request)) return new Response('Expected WebSocket upgrade', { status: 400 })
  const response = await target.fetch(request)
  if (!(response instanceof Response)) throw new TypeError('Invalid WebSocket response')
  return response
}

export function websocketHeaders(request: Request, protocol: unknown): Headers {
  if (!isUpgrade(request)) throw new TypeError('Expected WebSocket upgrade')
  const headers = new Headers()
  if (protocol !== null && protocol !== undefined) {
    if (
      typeof protocol !== 'string' ||
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(protocol) ||
      !request.headers
        .get('sec-websocket-protocol')
        ?.split(',')
        .some((name) => name.trim() === protocol)
    )
      throw new TypeError('Unrequested WebSocket protocol')
    headers.set('sec-websocket-protocol', protocol)
  }
  return headers
}

export function upgradeWebSocket(
  headers: Headers,
  initial: Uint8Array,
  dispatch: Dispatch,
): Response {
  const { 0: client, 1: server } = new WebSocketPair()
  const response = upgradeResponse(client, headers)
  new WebSocketConnection(server, initial).accept(dispatch)
  return response
}
