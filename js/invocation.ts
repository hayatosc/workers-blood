import type { WebSocketConnection } from './websocket.ts'
import type { Sockets } from './sockets.ts'
import type { QueueBatchLike } from './queue.ts'
import type { DurableObjectStateLike } from './worker.ts'
import type { EmailDelivery } from './email.ts'
import type { WorkflowRun } from './workflow.ts'

const encoder = new TextEncoder()

export function json(value: unknown): Uint8Array {
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError('Not a JSON value')
  return encoder.encode(text)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export class MissingBinding extends Error {}

export function binding(env: Record<string, unknown>, name: unknown): unknown {
  const value = typeof name === 'string' && Object.hasOwn(env, name) ? env[name] : undefined
  if (value === undefined) throw new MissingBinding('Binding not found')
  return value
}

export async function cancelUnused(stream: ReadableStream<Uint8Array> | null | undefined) {
  if (stream && !stream.locked) await stream.cancel().catch(() => undefined)
}

interface Source {
  stream: ReadableStream<Uint8Array>
  signal?: AbortSignal
  reader?: ReadableStreamDefaultReader<Uint8Array>
  ended?: boolean
}

export class Streams {
  private sources = new Map<number, Source>()
  private nextId = 1

  add(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): { id: number } {
    if (stream.locked) throw new TypeError('Stream already locked')
    const id = this.nextId++
    this.sources.set(id, { stream, signal })
    return { id }
  }

  private get(id: number): Source {
    const source = this.sources.get(id)
    if (!source) throw new Error('Unknown stream')
    return source
  }

  signal(id: number): AbortSignal | undefined {
    return this.get(id).signal
  }

  take(id: number): ReadableStream<Uint8Array> {
    const source = this.get(id)
    this.sources.delete(id)
    if (source.ended) return new ReadableStream<Uint8Array>({ start: (c) => c.close() })
    const reader = source.reader
    if (!reader) return source.stream
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const chunk = await reader.read()
            if (chunk.done) {
              reader.releaseLock()
              controller.close()
            } else controller.enqueue(chunk.value)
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
      { highWaterMark: 0 },
    )
  }

  async run(op: string, id: unknown): Promise<Uint8Array> {
    if (typeof id !== 'number') throw new TypeError('Invalid stream id')
    const source = this.get(id)
    switch (op) {
      case 'stream.used':
        return json(Boolean(source.reader || source.ended))
      case 'stream.cancel':
        this.sources.delete(id)
        source.reader?.releaseLock()
        await source.stream.cancel()
        return new Uint8Array()
      case 'stream.read': {
        if (source.ended) return new Uint8Array()
        const reader = (source.reader ??= source.stream.getReader())
        try {
          const chunk = await reader.read()
          if (chunk.done) {
            reader.releaseLock()
            source.reader = undefined
            source.ended = true
            return new Uint8Array()
          }
          return chunk.value.length ? chunk.value : this.run(op, id)
        } catch (error) {
          this.sources.delete(id)
          reader.releaseLock()
          throw error
        }
      }
      default:
        throw new Error('Unknown stream operation')
    }
  }
}

export class Invocation {
  readonly env: Record<string, unknown>
  readonly streams = new Streams()
  readonly values = new Map<number, unknown>()
  noRetry?: () => void
  sockets?: Sockets
  websocket?: WebSocketConnection
  upgrade?: { headers: Headers; initial: Uint8Array } | { response: Response }
  batch?: QueueBatchLike
  email?: EmailDelivery
  durable?: DurableObjectStateLike
  workflow?: WorkflowRun
  analyticsWrites = 0
  queueHandled = false
  readonly disposed = new Set<string>()
  request?: Request
  requestStream?: { id: number }
  responseBody?: ReadableStream<Uint8Array>
  publish?: (response: Response) => void
  writer?: WritableStreamDefaultWriter<Uint8Array>
  passThrough = false

  constructor(env: Record<string, unknown>) {
    this.env = env
  }

  save(value: unknown): { id: number } {
    const id = this.values.size + 1
    this.values.set(id, value)
    return { id }
  }

  value(id: unknown): unknown {
    if (typeof id !== 'number' || !this.values.has(id)) throw new Error('Unknown value')
    return this.values.get(id)
  }
}
