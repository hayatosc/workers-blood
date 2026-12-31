import { decodeWireText } from './abi.ts'
import { json, MissingBinding } from './invocation.ts'
import { RpcStub } from './rpc.ts'
import type { DurableObjectStateLike } from './worker.ts'

declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket }

const encoder = new TextEncoder()
const maxPendingBytes = 32 * 1024 * 1024
const maxPendingMessages = 128
export const WEBSOCKET_MAX_TAGS = 10
export const WEBSOCKET_MAX_TAG_BYTES = 256

function validTag(tag: unknown): tag is string {
  return typeof tag === 'string' && encoder.encode(tag).length <= WEBSOCKET_MAX_TAG_BYTES
}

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

export function webSocketMessageFrame(data: string | ArrayBuffer): Uint8Array {
  if (typeof data === 'string') return frame(0, encoder.encode(data))
  if (data instanceof ArrayBuffer) return frame(1, new Uint8Array(data))
  throw new TypeError('Invalid WebSocket message')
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

export function broadcastWebSockets(
  state: DurableObjectStateLike | undefined,
  tag: unknown,
  data: string | Uint8Array<ArrayBuffer>,
): Uint8Array {
  if (!state?.getWebSockets) throw new MissingBinding('No active Durable Object')
  if (tag !== undefined && !validTag(tag)) throw new TypeError('Invalid WebSocket tag')
  const peers = tag === undefined ? state.getWebSockets() : state.getWebSockets(tag)
  const result = { sent: 0, skipped: 0, failed: 0 }
  for (const peer of peers) {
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
  if (!Array.isArray(tags) || !tags.every(validTag)) throw new TypeError('Invalid WebSocket tags')
  const distinct = new Set(tags)
  if (distinct.size > WEBSOCKET_MAX_TAGS) throw new TypeError('Too many WebSocket tags')
  const { 0: client, 1: server } = new WebSocketPair()
  server.serializeAttachment(initial)
  state.acceptWebSocket(server, [...distinct])
  return upgradeResponse(client, headers)
}

function upgradeResponse(client: WebSocket, headers: Headers): Response {
  const init: ResponseInit & { webSocket: WebSocket } = { status: 101, headers, webSocket: client }
  return new Response(null, init)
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
      const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data)
      if (
        this.pendingCount >= maxPendingMessages ||
        this.pendingBytes + bytes.length > maxPendingBytes
      ) {
        this.stop(1013, 'Message backlog exceeded')
        return
      }
      this.pendingCount++
      this.pendingBytes += bytes.length
      this.enqueue(dispatch, frame(typeof data === 'string' ? 0 : 1, bytes))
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

  run(op: string, args: Record<string, unknown>, body: Uint8Array<ArrayBuffer>): Uint8Array {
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
      if (!Number.isSafeInteger(ms) || ms < 0)
        throw new TypeError('Invalid auto-response timestamp')
      return json(ms)
    }
    if (op === 'websocket.setState') {
      if (this.state instanceof Uint8Array) this.state = body
      else this.socket.serializeAttachment(body)
      return new Uint8Array()
    }
    if (this.stopped || this.socket.readyState !== WebSocket.OPEN)
      throw new Error('WebSocket closed')
    switch (op) {
      case 'websocket.text':
        this.socket.send(decodeWireText(body))
        break
      case 'websocket.binary':
        this.socket.send(body)
        break
      case 'websocket.close': {
        const { code } = args
        if (!validCloseCode(code) || body.length > 123)
          throw new TypeError('Invalid WebSocket close')
        this.socket.close(code, decodeWireText(body))
        this.stopped = true
        break
      }
      default:
        throw new Error('Unknown WebSocket operation')
    }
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
