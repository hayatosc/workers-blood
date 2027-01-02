import type { Socket, connect as cloudflareConnect } from 'cloudflare:sockets'
import { binding, isRecord, json } from './invocation.ts'
import type { RpcStub } from './rpc.ts'

function connectArgs(args: Record<string, unknown>): Parameters<typeof cloudflareConnect> {
  const {
    address,
    secure_transport: secureTransport = 'off',
    allow_half_open: allowHalfOpen = false,
  } = args
  if (
    typeof address !== 'string' ||
    !address ||
    typeof allowHalfOpen !== 'boolean' ||
    (secureTransport !== 'off' && secureTransport !== 'on' && secureTransport !== 'starttls')
  ) {
    throw new TypeError('Invalid TCP socket options')
  }
  return [address, { secureTransport, allowHalfOpen }]
}

function isHyperdrive(value: unknown): value is Record<string, unknown> & { connect(): Socket } {
  return isRecord(value) && typeof value.connect === 'function'
}

function timeout(): DOMException {
  return new DOMException('Socket deadline exceeded', 'TimeoutError')
}

// One absolute deadline per direction, shared by all current and future I/O.
class SocketSide {
  deadline = 0
  closed = false
  private timer?: ReturnType<typeof setTimeout>
  private pending = new Set<(error: Error) => void>()

  setDeadline(deadline: number): void {
    this.deadline = deadline
    clearTimeout(this.timer)
    if (!deadline || !this.pending.size) return
    const delay = deadline - Date.now()
    if (delay <= 0) {
      this.interrupt(timeout())
    } else {
      // Timers only accept signed 32-bit delays. Recheck the absolute time on wakeup.
      this.timer = setTimeout(() => this.setDeadline(deadline), Math.min(delay, 0x7fffffff))
    }
  }

  private interrupt(error: Error): void {
    clearTimeout(this.timer)
    for (const reject of this.pending) reject(error)
    this.pending.clear()
  }

  close(): void {
    this.closed = true
    this.interrupt(new Error('Socket side closed'))
  }

  async run<T>(start: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Socket side closed')
    if (this.deadline && this.deadline <= Date.now()) throw timeout()
    const { promise, reject, resolve } = Promise.withResolvers<T>()
    this.pending.add(reject)
    if (this.pending.size === 1) this.setDeadline(this.deadline)
    try {
      start().then(resolve, reject)
      return await promise
    } finally {
      this.pending.delete(reject)
      if (!this.pending.size) clearTimeout(this.timer)
    }
  }
}

class Connection {
  readonly socket: Socket
  readonly inbound?: 'tcp' | 'udp'
  readonly input = new SocketSide()
  readonly output = new SocketSide()
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private writer: WritableStreamDefaultWriter<Uint8Array>
  private buffered = false
  private reading?: Promise<Uint8Array>
  private readQueue = Promise.resolve()

  constructor(socket: Socket, inbound?: 'tcp' | 'udp') {
    this.socket = socket
    this.inbound = inbound
    this.reader = socket.readable.getReader()
    try {
      this.writer = socket.writable.getWriter()
    } catch (error) {
      this.reader.releaseLock()
      throw error
    }
  }

  private async chunk(): Promise<Uint8Array> {
    const { value, done } = await this.reader.read()
    if (done) return new Uint8Array()
    if (this.inbound === 'udp') {
      const packet = new Uint8Array(value.length + 1)
      packet.set(value)
      packet[value.length] = 1
      return packet
    }
    return value.length ? value : this.chunk()
  }

  readAhead(highWaterMark: number): void {
    if (this.inbound === 'udp' || this.input.closed || this.reading || this.buffered)
      throw new Error('Socket cannot start read-ahead')
    const reader = this.reader
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const result = await reader.read()
            if (result.done) {
              reader.releaseLock()
              controller.close()
            } else if (result.value.byteLength) controller.enqueue(result.value)
          } catch (error) {
            reader.releaseLock()
            throw error
          }
        },
        async cancel(reason: unknown) {
          try {
            await reader.cancel(reason)
          } finally {
            reader.releaseLock()
          }
        },
      },
      { highWaterMark, size: (chunk) => chunk.byteLength },
    )
    this.reader = stream.getReader()
    this.buffered = true
  }

  read(capacity?: number): Promise<Uint8Array> {
    // Timing out cannot cancel a single stream read. Retain it for the next caller,
    // and serialize consumers so no byte is dropped or delivered twice.
    const result = this.readQueue.then(async () => {
      try {
        const bytes = await this.input.run(() => (this.reading ??= this.chunk()))
        if (capacity !== undefined && bytes.length > capacity) {
          this.reading = Promise.resolve(bytes.subarray(capacity))
          return bytes.subarray(0, capacity)
        }
        this.reading = undefined
        return bytes
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'TimeoutError'))
          this.reading = undefined
        throw error
      }
    })
    this.readQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async write(body: Uint8Array): Promise<Uint8Array> {
    await this.output.run(() => this.writer.write(body))
    return json(body.byteLength)
  }

  async closeRead(): Promise<void> {
    if (this.input.closed) throw new Error('Socket read side closed')
    this.input.close()
    this.reading = undefined
    try {
      await this.reader.cancel()
    } finally {
      this.reader.releaseLock()
    }
  }

  async closeWrite(): Promise<void> {
    if (this.output.closed) throw new Error('Socket write side closed')
    this.output.close()
    try {
      await this.writer.close()
    } finally {
      this.writer.releaseLock()
    }
  }

  startTls(): Socket {
    if (this.inbound) throw new Error('Cannot upgrade an inbound socket')
    if (this.buffered) throw new Error('Cannot upgrade a socket with read-ahead enabled')
    if (this.input.closed || this.output.closed) throw new Error('Socket side closed')
    if (this.reading) throw new Error('Consume the pending read before upgrading TLS')
    // The runtime takes ownership of the unlocked plaintext streams during the upgrade.
    this.reader.releaseLock()
    this.writer.releaseLock()
    try {
      const upgraded = this.socket.startTls()
      this.input.close()
      this.output.close()
      return upgraded
    } catch (error) {
      // A synchronous refusal does not consume the plaintext socket.
      this.reader = this.socket.readable.getReader()
      this.writer = this.socket.writable.getWriter()
      throw error
    }
  }

  async release(): Promise<void> {
    const pending = this.reading || (this.buffered && this.socket.readable.locked)
    const cancellation = pending && !this.input.closed ? this.reader.cancel() : undefined
    this.input.close()
    this.output.close()
    this.reader.releaseLock()
    this.writer.releaseLock()
    await cancellation
  }

  async close(): Promise<void> {
    try {
      await this.release()
    } finally {
      await this.socket.close()
    }
  }
}

export class Sockets {
  private connections = new Map<number, Connection>()
  private nextId = 1

  async hyperdrive(
    op: string,
    args: Record<string, unknown>,
    env: Record<string, unknown>,
  ): Promise<Uint8Array> {
    const drive = binding(env, args.name)
    if (!isHyperdrive(drive)) throw new TypeError('Invalid Hyperdrive binding')
    switch (op) {
      case 'hyperdrive.connect':
        return this.add(drive.connect())
      case 'hyperdrive.connection_string': {
        const value = drive.connectionString
        if (typeof value !== 'string' || !value.trim() || !value.isWellFormed())
          throw new TypeError('Invalid Hyperdrive connection string')
        return json(value)
      }
      case 'hyperdrive.parameters': {
        const { host, ip, port, user, password, database } = drive
        if (
          typeof host !== 'string' ||
          !host.trim() ||
          (ip !== undefined && typeof ip !== 'string') ||
          typeof port !== 'number' ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65535 ||
          typeof user !== 'string' ||
          typeof password !== 'string' ||
          typeof database !== 'string'
        )
          throw new TypeError('Invalid Hyperdrive parameters')
        return json({ host, ip, port, user, password, database })
      }
      default:
        throw new Error('Unknown Hyperdrive operation')
    }
  }

  private async register(
    socket: Socket,
    previous?: Connection,
    inbound?: 'tcp' | 'udp',
  ): Promise<number> {
    // A failed dial can reject both promises. Stream errors remain visible to I/O.
    socket.closed.catch(() => {})
    try {
      await socket.opened
      const connection = new Connection(socket, inbound)
      if (previous) {
        connection.input.setDeadline(previous.input.deadline)
        connection.output.setDeadline(previous.output.deadline)
      }
      const id = this.nextId++
      this.connections.set(id, connection)
      return id
    } catch (error) {
      await socket.close().catch(() => {})
      throw error
    }
  }

  private async add(socket: Socket, previous?: Connection): Promise<Uint8Array> {
    return json({ id: await this.register(socket, previous) })
  }

  async accept(socket: Socket, handle: (bytes: Uint8Array) => Promise<unknown>): Promise<void> {
    const protocol = socket.protocol ?? 'tcp'
    if (protocol !== 'tcp' && protocol !== 'udp') throw new TypeError('Invalid socket protocol')
    const id = await this.register(socket, undefined, protocol)
    let completed = false
    try {
      await handle(json({ id, protocol }))
      completed = true
    } finally {
      const connection = this.connections.get(id)
      this.connections.delete(id)
      const release = connection?.release()
      if (completed) await release
      else await release?.catch(() => undefined)
    }
  }

  async connectService(service: RpcStub, args: Record<string, unknown>): Promise<Uint8Array> {
    return this.add(service.connect(...connectArgs(args)))
  }

  async run(
    op: string,
    args: Record<string, unknown>,
    body: Uint8Array,
    capacity = 0,
  ): Promise<Uint8Array> {
    if (op === 'socket.connect') {
      const options = connectArgs(args)
      const { connect } = await import('cloudflare:sockets')
      return this.add(connect(...options))
    }
    const { id, deadline } = args
    if (typeof id !== 'number') throw new TypeError('Invalid socket id')
    const connection = this.connections.get(id)
    if (!connection) throw new Error('Unknown socket')
    const { socket, input, output } = connection
    switch (op) {
      case 'socket.read_ahead': {
        const size = args.size
        if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || size > 0xffffffff)
          throw new TypeError('Invalid socket read-ahead size')
        connection.readAhead(size)
        break
      }
      case 'socket.read':
      case 'socket.readInto':
      case 'socket.receive':
        if ((op === 'socket.receive') !== (connection.inbound === 'udp'))
          throw new TypeError('Socket read protocol mismatch')
        if (op === 'socket.readInto') {
          if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 0x7fffffff)
            throw new TypeError('Invalid socket read capacity')
          return connection.read(capacity)
        }
        return connection.read()
      case 'socket.write':
        return connection.write(body)
      case 'socket.local_addr':
        return json((await socket.opened).localAddress ?? null)
      case 'socket.remote_addr':
        return json((await socket.opened).remoteAddress ?? null)
      case 'socket.start_tls': {
        const upgraded = connection.startTls()
        this.connections.delete(id)
        return this.add(upgraded, connection)
      }
      case 'socket.set_deadline':
      case 'socket.set_read_deadline':
      case 'socket.set_write_deadline':
        if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline < 0) {
          throw new TypeError('Invalid socket deadline')
        }
        if (op !== 'socket.set_write_deadline') input.setDeadline(deadline)
        if (op !== 'socket.set_read_deadline') output.setDeadline(deadline)
        break
      case 'socket.close_read':
        await connection.closeRead()
        break
      case 'socket.close_write':
        await connection.closeWrite()
        break
      case 'socket.close':
        this.connections.delete(id)
        await connection.close()
        break
      default:
        throw new Error('Unknown socket operation')
    }
    return json(true)
  }
}
