import { decodeWireText } from './abi.ts'
import { json } from './invocation.ts'

declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket }

const encoder = new TextEncoder()
const maxPendingBytes = 32 * 1024 * 1024
const maxPendingMessages = 128

type Dispatch = (connection: WebSocketConnection, event: Uint8Array) => Promise<void>

function frame(tag: number, body: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + body.length)
  bytes[0] = tag
  bytes.set(body, 1)
  return bytes
}

export class WebSocketConnection {
  private readonly socket: WebSocket
  private state: Uint8Array
  private tail = Promise.resolve()
  private pendingBytes = 0
  private pendingCount = 0
  private stopped = false

  constructor(socket: WebSocket, initial: Uint8Array) {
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
      if (socket.readyState === WebSocket.CLOSING) socket.close()
      this.enqueue(dispatch, frame(2, json({ code, reason, was_clean: wasClean })))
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
    if (op === 'websocket.state') return this.state
    if (op === 'websocket.setState') {
      this.state = body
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
        if (
          typeof code !== 'number' ||
          !Number.isInteger(code) ||
          code < 1000 ||
          code > 4999 ||
          [1004, 1005, 1006, 1015].includes(code) ||
          body.length > 123
        )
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

export function websocketHeaders(request: Request, protocol: unknown): Headers {
  if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
    throw new TypeError('Expected WebSocket upgrade')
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
  const init: ResponseInit & { webSocket: WebSocket } = { status: 101, headers, webSocket: client }
  const response = new Response(null, init)
  new WebSocketConnection(server, initial).accept(dispatch)
  return response
}
