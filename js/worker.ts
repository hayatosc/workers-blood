// Cloudflare Workers JSPI bridge for Blood `wasm32-unknown-unknown` modules.
//
// Each event instantiates a fresh Wasm instance so traps and JSPI suspension
// frames never leak across invocations. Uses standardized JSPI (`WebAssembly.Suspending`
// and `WebAssembly.promising`), supported by Cloudflare `workerd` and Node 24+.

import {
  isUnsigned,
  encodeRequest,
  decodeResponse,
  decodeRequest,
  decodeWireText,
  encodeResponse,
  generatedBodyStream,
  optionalU32,
  startResponse,
  streamWriter,
} from './abi.ts'
import {
  encodeActiveSpanContext,
  encodePlainJson,
  hasMethod,
  Invocation,
  TraceSpans,
  type TracingLike,
  isBodyStream,
  isObject,
  isRecord,
  lookupBinding,
  json,
  MissingBinding,
  spanFields,
} from './invocation.ts'
import {
  RpcStub,
  callService,
  decodeRpcJson,
  decodeRpcReply,
  encodeRpcJson,
  openService,
  type JsonValue,
  type RpcReply,
} from './rpc.ts'
import {
  encodeDurableAlarm,
  runDurableCall,
  type DurableAlarmInfoLike,
  type DurableStorageLike,
} from './durable.ts'
import { decodeFailure, encodeFailure, internalErrorResponse } from './failure.ts'
import { EmailDelivery, sendEmail, type EmailMessageLike } from './email.ts'
import { runAiCall } from './ai.ts'
import { runImagesCall, runVideoCall, transformMedia } from './images.ts'
import { htmlAttribute, htmlText, HtmlVisits, rewriteHtml } from './html.ts'
import { runAbortCall } from './abort.ts'
import { runFetchCall, runHonoCall } from './fetch.ts'
import { isKvNamespace, runKvCall } from './kv.ts'
import { runCacheCall, runEdgeCacheCall, type EdgeCacheLike } from './cache.ts'
import {
  runWorkflowCall,
  WorkflowSubscriptions,
  workflowEvent,
  type WorkflowEventLike,
  type WorkflowStepLike,
  type WorkflowStepContextLike,
} from './workflow.ts'
import { runVectorizeCall } from './vectorize.ts'
import type { Socket } from 'cloudflare:sockets'
import { Sockets } from './sockets.ts'
import { classifyD1Error, runD1, runD1Call, type D1DatabaseLike } from './d1.ts'
import {
  applyQueueDispositions,
  runQueueCall,
  decodeQueueResults,
  prepareQueueBatch,
  type QueueBatchLike,
} from './queue.ts'
import { PendingCalls } from './pending.ts'
import { runR2Call, runR2, type R2BucketLike } from './r2.ts'
import { runAnalyticsCall, sendPipeline } from './analytics.ts'
import { formatTrap } from './trap.ts'
import {
  upgradeWebSocket,
  websocketHeaders,
  hibernatingWebSocket,
  broadcastWebSockets,
  countOpenWebSockets,
  forwardWebSocket,
  WebSocketClients,
  WebSocketConnection,
  webSocketMessageFrame,
  webSocketPeers,
  webSocketCloseFrame,
} from './websocket.ts'

export type WorkerEnv = Record<string, unknown>

export interface ExecutionContextLike {
  readonly tracing?: TracingLike
  readonly props?: unknown
  readonly exports?: unknown
  readonly cache?: EdgeCacheLike
  waitUntil?(promise: Promise<unknown>): void
  passThroughOnException?(): void
}

export interface HonoContextLike {
  readonly req: { readonly raw: Request; param(): Record<string, string | undefined> }
  readonly env?: object
  readonly executionCtx?: ExecutionContextLike
  readonly res: Response
  readonly finalized: boolean
  get(name: string): unknown
  set(name: string, value: unknown): void
  header(name: string, value?: string, options?: { append?: boolean }): void
}

export interface PagesContextLike extends ExecutionContextLike {
  readonly request: Request
  readonly env: object
  readonly functionPath: string
  readonly params: Record<string, string | readonly string[] | undefined>
  readonly data?: unknown
  next(input: Request, init?: RequestInit): Promise<Response>
}

function isPagesContext(ctx?: ExecutionContextLike): ctx is PagesContextLike {
  return (
    ctx !== undefined &&
    'functionPath' in ctx &&
    typeof ctx.functionPath === 'string' &&
    'params' in ctx &&
    isRecord(ctx.params) &&
    'next' in ctx &&
    typeof ctx.next === 'function'
  )
}

export interface ScheduledEventLike {
  cron: string
  scheduledTime: number
  noRetry?(): void
}

export interface WorkerHandler {
  connect?(socket: Socket, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<void>
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<Response>
  queue(batch: QueueBatchLike, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<void>
}

export interface ScheduledWorkerHandler extends WorkerHandler {
  scheduled(event: ScheduledEventLike, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<void>
}

interface TailErrorLike {
  readonly name: string
  readonly message: string
  readonly stack?: string
}

export interface TailItemLike {
  readonly scriptName: string | null
  readonly eventTimestamp: number | null
  readonly event: unknown
  readonly outcome: string
  readonly logs: readonly {
    timestamp: number
    level: string
    message: unknown
    errorInfo?: readonly (TailErrorLike | null)[]
  }[]
  readonly exceptions: readonly (TailErrorLike & { timestamp: number })[]
  readonly truncated?: boolean
  readonly cpuTime?: number
  readonly wallTime?: number
  readonly executionModel?: string
  readonly entrypoint?: string
  readonly scriptVersion?: { id?: string; tag?: string; message?: string }
  readonly scriptTags?: readonly string[]
  readonly dispatchNamespace?: string
  readonly durableObjectId?: string
  readonly preview?: { id: string; slug: string; name: string }
  readonly tailAttributes?: Record<string, boolean | number | string>
  readonly diagnosticsChannelEvents?: readonly {
    timestamp: number
    channel: string
    message: unknown
  }[]
}

export interface TailWorkerHandler extends ScheduledWorkerHandler {
  tail(events: readonly TailItemLike[], env: WorkerEnv, ctx?: ExecutionContextLike): Promise<void>
}

export interface EmailWorkerHandler extends TailWorkerHandler {
  email(message: EmailMessageLike, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<void>
}

type BloodWasmExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory
  blood_alloc(size: number, align: number): number
  blood_free(ptr: number, size: number): void
}

function isWasmFunction(
  value: WebAssembly.ExportValue | undefined,
): value is (...args: number[]) => void {
  return typeof value === 'function'
}

function checkBloodExports(exports: WebAssembly.Exports): asserts exports is BloodWasmExports {
  if (!(exports.memory instanceof WebAssembly.Memory))
    throw new Error('wasm module does not export memory')
  if (!isWasmFunction(exports.blood_alloc))
    throw new Error('wasm module does not export blood_alloc')
  if (!isWasmFunction(exports.blood_free)) throw new Error('wasm module does not export blood_free')
}

function isD1Database(value: unknown): value is D1DatabaseLike {
  return isRecord(value) && typeof value.prepare === 'function'
}

function isR2Bucket(value: unknown): value is R2BucketLike {
  return isRecord(value) && typeof value.get === 'function'
}

const asyncImports = new WeakMap<WebAssembly.Module, string[]>()

function linkImports(
  module: WebAssembly.Module,
  env: Record<string, WebAssembly.JspiImportValue>,
  handlers: Record<string, (...args: never[]) => Promise<unknown>>,
): WebAssembly.JspiImports {
  let names = asyncImports.get(module)
  if (!names) {
    names = WebAssembly.Module.imports(module)
      .filter(
        (item) =>
          item.module === 'env' && item.kind === 'function' && Object.hasOwn(handlers, item.name),
      )
      .map((item) => item.name)
    asyncImports.set(module, names)
  }
  for (const name of names) env[name] = new WebAssembly.Suspending(handlers[name])
  return { env }
}

const encoder = new TextEncoder()

function readBytes(exports: BloodWasmExports, ptr: number, len: number): Uint8Array {
  const p = ptr >>> 0
  const n = len >>> 0
  return new Uint8Array(exports.memory.buffer, p, n)
}

function readStr(exports: BloodWasmExports, ptr: number, len: number): string {
  return decodeWireText(readBytes(exports, ptr, len))
}

function writeOut(
  exports: BloodWasmExports,
  outPtr: number,
  outLen: number,
  data: Uint8Array,
): number {
  const cap = outLen >>> 0
  if (data.byteLength > cap) {
    // Signal required buffer length using the negative encoding expected by `pkg/workers/src/host/host.blood`.
    return -(data.byteLength + 3)
  }
  new Uint8Array(exports.memory.buffer, outPtr >>> 0, data.byteLength).set(data)
  return data.byteLength
}

function writeConsole(record: Record<string, unknown>) {
  switch (record.level) {
    case 'trace':
    case 'debug':
      return console.debug(record)
    case 'info':
      return console.info(record)
    case 'warn':
      return console.warn(record)
    case 'error':
      return console.error(record)
    default:
      throw new TypeError('Invalid log level')
  }
}

function requireExports(getExports: () => BloodWasmExports | null): BloodWasmExports {
  const exports = getExports()
  if (!exports) throw new Error('wasm exports accessed before instantiation')
  return exports
}

interface EntryClients {
  /** The event this entry runs for, and whether an `on_*` of `wb_main` took it. */
  readonly event: string
  taken?: boolean
  spans?: TraceSpans
  websockets?: WebSocketClients
  subscriptions?: WorkflowSubscriptions
}

interface BodyProducer {
  writer: ReturnType<typeof streamWriter>
  signal: AbortSignal
}

async function runKvWrite(write: (() => Promise<void>) | undefined) {
  if (!write) return -2
  await write()
  return 0
}

function createImports(
  wasmModule: WebAssembly.Module,
  invocation: Invocation,
  clients: EntryClients,
  ctx: ExecutionContextLike | undefined,
  background: boolean,
  producer: BodyProducer | undefined,
  getExports: () => BloodWasmExports | null,
  onResponse: (response: Uint8Array | RpcReply) => void,
  onQueueResult: (bytes: Uint8Array) => void,
): WebAssembly.JspiImports {
  const { env } = invocation
  let pending: Uint8Array | undefined
  let lastFailure: Uint8Array | undefined
  let lastTimeNs = 0n
  const copyResult = (outPtr: number, outLen: number, data: Uint8Array) =>
    writeOut(requireExports(getExports), outPtr, outLen, data)
  const sendResult: typeof copyResult = (outPtr, outLen, data) => {
    const rc = copyResult(outPtr, outLen, data)
    pending = rc < -2 ? data : undefined
    return rc
  }
  // Blood reads the details with `wb_take_failure`, so a refused call itself stays one integer.
  const failed = (error: unknown) => {
    lastFailure = encodeFailure(error)
    return -1
  }
  const refused = (error: unknown) => {
    if (error instanceof MissingBinding) return -2
    if (error instanceof DOMException && error.name === 'TimeoutError') return -3
    return failed(error)
  }
  function readBinding<T>(
    exports: BloodWasmExports,
    ptr: number,
    len: number,
    check: (value: unknown) => value is T,
  ) {
    const value = lookupBinding(env, readStr(exports, ptr, len))
    return check(value) ? value : undefined
  }

  function bindingImport<T>(
    check: (value: unknown) => value is T,
    read: (target: T, request: Uint8Array) => Promise<Uint8Array | undefined>,
    reply: typeof copyResult,
  ) {
    return async (
      nsPtr: number,
      nsLen: number,
      ptr: number,
      len: number,
      outPtr: number,
      outLen: number,
    ) => {
      const exports = requireExports(getExports)
      const target = readBinding(exports, nsPtr, nsLen, check)
      if (!target) return -2
      const result = await read(target, readBytes(exports, ptr, len))
      return result === undefined ? -1 : reply(outPtr, outLen, result)
    }
  }

  const call = async (
    op: string,
    args: Record<string, unknown>,
    wasmBody: Uint8Array,
    capacity: number,
  ): Promise<Uint8Array> => {
    const dot = op.indexOf('.')
    switch (dot < 0 ? op : op.slice(0, dot)) {
      case 'abort':
        return runAbortCall(op, args, invocation)
      case 'edgeCache':
        return runEdgeCacheCall(op, ctx?.cache, wasmBody)
      case 'response':
        if (invocation.upgrade) throw new Error('Already upgraded')
        if (invocation.hono?.delegated) throw new Error('Response already delegated')
        if (background) throw new Error('Not a foreground fetch')
        break
      case 'hono':
        if (background) throw new Error('Not a foreground middleware')
        return runHonoCall(op, args, wasmBody, invocation)
      case 'cache':
        return runCacheCall(op, args, wasmBody, invocation, defer)
      case 'd1':
        return runD1Call(op, args, wasmBody, invocation, failed)
      case 'queue':
        return runQueueCall(op, args, wasmBody, invocation)
      case 'email':
        if (op === 'email.send') return sendEmail(invocation, args.name, wasmBody)
        if (background || !invocation.email) throw new Error('No active email delivery')
        return invocation.email.run(op, args, invocation)
      case 'ai':
        return runAiCall(op, args, wasmBody, invocation)
      case 'images':
        return runImagesCall(op, args, invocation)
      case 'video':
        return runVideoCall(op, args, invocation)
      case 'kv':
        return runKvCall(op, args, wasmBody, invocation)
      case 'r2':
        return runR2Call(op, args, wasmBody, invocation)
      case 'durable':
        return runDurableCall(op, args, wasmBody, invocation)
      case 'analytics':
        return runAnalyticsCall(op, args, invocation, wasmBody)
      case 'pipeline':
        if (op === 'pipeline.send') return sendPipeline(invocation, args.name, wasmBody)
        throw new TypeError('Unknown Pipeline operation')
      case 'workflow':
        if (op.startsWith('workflow.subscription.'))
          return (clients.subscriptions ??= new WorkflowSubscriptions()).run(
            op,
            args,
            wasmBody,
            invocation,
          )
        return runWorkflowCall(op, args, wasmBody, invocation)
      case 'vectorize':
        return runVectorizeCall(op, args, wasmBody, invocation)
      case 'socket':
        return (invocation.sockets ??= new Sockets()).run(
          op,
          args,
          op === 'socket.write' ? wasmBody.slice() : wasmBody,
          capacity,
        )
      case 'env':
        if (op !== 'env.vars') throw new TypeError('Unknown environment operation')
        return json(
          Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === 'string')),
        )
      case 'hyperdrive':
        return (invocation.sockets ??= new Sockets()).hyperdrive(op, args, env)
      case 'websocket':
        if (op.startsWith('websocket.client.'))
          return (clients.websockets ??= new WebSocketClients()).run(op, args, wasmBody, invocation)
        if (op === 'websocket.countOpen') {
          if (wasmBody.length) throw new TypeError('Unexpected WebSocket count payload')
          return json(countOpenWebSockets(invocation.durable, args.tag))
        }
        if (op === 'websocket.broadcastText' || op === 'websocket.broadcastBinary')
          return broadcastWebSockets(
            invocation.durable,
            args.tag,
            op === 'websocket.broadcastText' ? decodeWireText(wasmBody) : wasmBody.slice(),
            args.others === true ? invocation.websocket : undefined,
          )
        if (op === 'websocket.peers') return webSocketPeers(invocation, args.tag)
        if (args.id !== undefined) {
          const peer = invocation.value(args.id)
          if (!(peer instanceof WebSocketConnection)) throw new TypeError('Invalid WebSocket peer')
          return peer.run(op, args, wasmBody)
        }
        if (
          op === 'websocket.upgrade' ||
          op === 'websocket.hibernate' ||
          op === 'websocket.forward'
        ) {
          if (
            background ||
            !invocation.request ||
            invocation.writer ||
            invocation.responseBody ||
            invocation.upgrade
          )
            throw new Error('Invalid WebSocket upgrade')
          if (op === 'websocket.forward') {
            invocation.upgrade = {
              response: await forwardWebSocket(invocation.value(args.id), invocation.request),
            }
            return new Uint8Array()
          }
          if (!handles(workerExports(wasmModule), 'wb_handle_websocket'))
            throw new Error('Missing WebSocket handler')
          const headers = websocketHeaders(invocation.request, args.protocol)
          const body = wasmBody.slice()
          invocation.upgrade =
            op === 'websocket.hibernate'
              ? { response: hibernatingWebSocket(invocation.durable, headers, body, args.tags) }
              : { headers, initial: body }
          return new Uint8Array()
        }
        if (!invocation.websocket || background) throw new Error('Missing WebSocket connection')
        return invocation.websocket.run(op, args, wasmBody)
      case 'stream': {
        let option = args.format
        if (op === 'stream.readInto') option = capacity
        if (op === 'stream.part') option = args.size
        if (op === 'stream.withLength') option = args.length
        return invocation.streams.run(op, args.id, option, args.timeout_ms)
      }
      case 'pages': {
        if (!invocation.request || !isPagesContext(ctx))
          throw new MissingBinding('Missing Pages context')
        if (op === 'pages.route')
          return json({ function_path: ctx.functionPath, params: ctx.params })
        if (op === 'pages.data') {
          const { data } = ctx
          const { name } = args
          if (typeof name !== 'string') throw new TypeError('Invalid Pages field')
          return encodePlainJson(
            isObject(data) && Object.hasOwn(data, name) ? (data[name] ?? null) : null,
          )
        }
        if (op === 'pages.next' && !background)
          return json(invocation.save({ fetch: ctx.next.bind(ctx) }))
        throw new Error('Invalid Pages operation')
      }
    }
    switch (op) {
      case 'media.transform':
        return transformMedia(args, invocation)
      case 'html.text':
        return htmlText(args, invocation)
      case 'html.attribute':
        return htmlAttribute(args, invocation)
      case 'html.attributes':
        return htmlAttribute(args, invocation, wasmBody)
      case 'html.visit': {
        const { writer } = invocation
        if (!writer || typeof args.id !== 'number') throw new Error('Invalid HTML visit')
        const source = invocation.streams.takeForTransform(args.id)
        const selectors: unknown = JSON.parse(decodeWireText(wasmBody))
        return json(
          invocation.save(
            new HtmlVisits(source, selectors, (output) => writer.writeStream(output)),
          ),
        )
      }
      case 'html.next': {
        const visits = invocation.value(args.id)
        if (!(visits instanceof HtmlVisits)) throw new TypeError('Invalid HTML visit')
        return visits.next(wasmBody.slice())
      }
      case 'html.rewrite':
        return rewriteHtml(args.id, wasmBody, invocation)
      case 'scheduled.noRetry':
        if (!invocation.noRetry) throw new Error('Missing scheduled controller')
        invocation.noRetry()
        break
      case 'context.props':
        return encodeRpcJson(ctx?.props ?? null)
      case 'rpc.client': {
        const stub = invocation.value(args.id)
        if (!(stub instanceof RpcStub)) throw new TypeError('Invalid RPC stub')
        return json(invocation.save(stub.requestClient(args.method)))
      }
      case 'rpc.body': {
        const input = invocation.rpcInput
        if (input === undefined) return json(null)
        if (input === null) throw new Error('RPC stream already consumed')
        invocation.rpcInput = null
        return json(input)
      }
      case 'service.open':
        return openService(invocation, args.name)
      case 'service.call':
        return callService(invocation, args, wasmBody.slice())
      case 'service.loopback':
        return openService(invocation, args.name, { exports: ctx?.exports, props: wasmBody })
      case 'service.connect':
      case 'service.rpcResponse':
      case 'service.rpcStream':
      case 'service.rpc': {
        const service = invocation.value(args.id)
        if (!(service instanceof RpcStub) || service.kind !== 'Service')
          throw new TypeError('Invalid service stub')
        if (op === 'service.connect')
          return (invocation.sockets ??= new Sockets()).connectService(service, args)
        return service.call(args, wasmBody, invocation.streams, op)
      }
      case 'context.pass':
        if (background || !ctx?.passThroughOnException || !invocation.request)
          throw new Error('Missing fetch context')
        ctx.passThroughOnException()
        invocation.passThrough = true
        break
      case 'body.generate': {
        if (!handles(workerExports(wasmModule), 'wb_handle_body'))
          throw new Error('Missing body producer')
        const body = wasmBody.slice()
        const stream = generatedBodyStream(args.length)
        const failure = new AbortController()
        const writer = streamWriter(stream.writable, () =>
          invocation.releaseProducer(failure.signal),
        )
        const produce = async () => {
          try {
            await runWithBytes(wasmModule, invocation, ctx, 'wb_handle_body', body, {
              writer,
              signal: failure.signal,
            })
            await writer.close()
          } catch (error) {
            failure.abort(error)
            await writer.abort(error)
          } finally {
            writer.releaseLock()
          }
        }
        void produce()
        return json(invocation.streams.add(stream.readable, failure.signal))
      }
      case 'body.write':
        if (!producer) throw new Error('Not a body producer')
        if (wasmBody.length) await producer.writer.write(wasmBody.slice())
        break
      case 'body.writeStream':
        if (
          !producer ||
          typeof args.id !== 'number' ||
          invocation.streams.signal(args.id) === producer.signal
        )
          throw new Error('Invalid body stream write')
        await producer.writer.writeStream(invocation.streams.takeForTransform(args.id))
        break
      case 'context.task': {
        if (!handles(workerExports(wasmModule), 'wb_handle_task'))
          throw new Error('Missing task handler')
        const body = wasmBody.slice()
        if (defer(() => runWithBytes(wasmModule, invocation, ctx, 'wb_handle_task', body)) !== 0)
          throw new Error('Failed to register task')
        break
      }
      case 'response.body':
        if (!invocation.request || invocation.responseBody || typeof args.id !== 'number')
          throw new Error('Invalid response stream')
        invocation.responseBody = invocation.streams.take(args.id)
        break
      case 'response.start': {
        if (!invocation.publish || invocation.writer) throw new Error('Invalid stream start')
        const { response, writer } = startResponse(wasmBody, invocation.request?.method === 'HEAD')
        invocation.writer = writer
        invocation.publish(response)
        break
      }
      case 'response.write':
        if (!invocation.writer) throw new Error('Missing stream writer')
        await invocation.writer.write(wasmBody.slice())
        break
      case 'response.writeStream':
        if (!invocation.writer || typeof args.id !== 'number')
          throw new Error('Invalid stream write')
        await invocation.writer.writeStream(invocation.streams.takeForTransform(args.id))
        break
      default:
        return runFetchCall(op, args, wasmBody, invocation)
    }
    return new Uint8Array()
  }
  const fetchImport =
    (withStatus: boolean) =>
    async (reqPtr: number, reqLen: number, outPtr: number, outLen: number) => {
      const exports = requireExports(getExports)
      const reqBytes = readBytes(exports, reqPtr, reqLen)
      try {
        const resp = await globalThis.fetch(decodeRequest(reqBytes))
        const out = await encodeResponse(resp, undefined, withStatus ? resp.statusText : '')
        return sendResult(outPtr, outLen, out)
      } catch (error) {
        return failed(error)
      }
    }
  const defer = (start: () => Promise<unknown>): number => {
    if (typeof ctx?.waitUntil !== 'function') return -1
    const task = Promise.withResolvers<unknown>()
    try {
      ctx.waitUntil(task.promise)
    } catch {
      task.resolve(undefined)
      return -1
    }
    task.resolve(Promise.resolve().then(start))
    return 0
  }

  const calls = new PendingCalls(
    (op, args, body) => call(op, args, body, 0),
    defer,
    // A class can also be this Worker's own export, which `durable.call` looks up itself.
    (op, { binding: name }) => !op.startsWith('kv.') || lookupBinding(env, name) !== undefined,
  )

  const kvPut = (
    nsPtr: number,
    nsLen: number,
    keyPtr: number,
    keyLen: number,
    valPtr: number,
    valLen: number,
    ttlSec: number | bigint,
  ) => {
    const exports = requireExports(getExports)
    const ns = readBinding(exports, nsPtr, nsLen, isKvNamespace)
    if (!ns) return undefined
    const key = readStr(exports, keyPtr, keyLen)
    const value = readBytes(exports, valPtr, valLen).slice()
    const ttl = Number(ttlSec)
    const opts = ttl > 0 ? { expirationTtl: ttl } : undefined
    return () => ns.put(key, value, opts)
  }

  const kvDelete = (nsPtr: number, nsLen: number, keyPtr: number, keyLen: number) => {
    const exports = requireExports(getExports)
    const ns = readBinding(exports, nsPtr, nsLen, isKvNamespace)
    if (!ns) return undefined
    const key = readStr(exports, keyPtr, keyLen)
    return () => ns.delete(key)
  }

  return linkImports(
    wasmModule,
    {
      wb_take_result(outPtr: number, outLen: number) {
        const data = pending
        pending = undefined
        return data ? copyResult(outPtr, outLen, data) : -1
      },
      wb_take_failure(outPtr: number, outLen: number) {
        if (!lastFailure) return -1
        const rc = copyResult(outPtr, outLen, lastFailure)
        if (rc >= 0) lastFailure = undefined
        return rc
      },
      wb_fail_event(ptr: number, len: number) {
        throw new Error(readStr(requireExports(getExports), ptr, len))
      },
      wb_now_ns() {
        const ms = performance.now()
        const ns = BigInt(Math.floor(ms)) * 1_000_000n + BigInt(Math.floor((ms % 1) * 1_000_000))
        if (ns > lastTimeNs) lastTimeNs = ns
        return lastTimeNs
      },
      wb_wall_ns() {
        return BigInt(Date.now()) * 1_000_000n
      },
      wb_zone_offset(ms: bigint) {
        return -60 * new Date(Number(ms)).getTimezoneOffset()
      },
      wb_span_context(outPtr: number, outLen: number) {
        try {
          const data = encodeActiveSpanContext(ctx?.tracing)
          return data ? copyResult(outPtr, outLen, data) : 0
        } catch {
          return -1
        }
      },
      wb_span_annotate(namePtr: number, nameLen: number, fieldsPtr: number, fieldsLen: number) {
        try {
          const span = ctx?.tracing?.getActiveSpan()
          if (!span?.isTraced) return
          const exports = requireExports(getExports)
          if (nameLen) span.updateName?.(readStr(exports, namePtr, nameLen))
          spanFields(span, JSON.parse(readStr(exports, fieldsPtr, fieldsLen)))
        } catch {
          return
        }
      },
      wb_span_begin(ptr: number, len: number, outPtr: number, outLen: number) {
        try {
          if (!ctx?.tracing) return 0
          const exports = requireExports(getExports)
          const record: unknown = JSON.parse(readStr(exports, ptr, len))
          const spans = (clients.spans ??= new TraceSpans(ctx.tracing))
          return spans.begin(record, (bytes) => writeOut(exports, outPtr, outLen, bytes))
        } catch {
          return -1
        }
      },
      wb_span_end(ptr: number, len: number) {
        try {
          clients.spans?.end(JSON.parse(readStr(requireExports(getExports), ptr, len)))
        } catch {
          return
        }
      },
      wb_console(ptr: number, len: number) {
        const record: unknown = JSON.parse(readStr(requireExports(getExports), ptr, len))
        if (!isRecord(record) || typeof record.message !== 'string')
          throw new TypeError('Invalid log record')
        if (!clients.spans || typeof record.span_id !== 'string') return writeConsole(record)
        return clients.spans.emit(record.trace_id, record.span_id, () => writeConsole(record))
      },
      wb_write_response(ptr: number, len: number) {
        const exports = requireExports(getExports)
        onResponse(readBytes(exports, ptr, len).slice())
      },
      wb_write_rpc_stream(id: number) {
        onResponse({ id: id >>> 0 })
      },
      wb_write_rpc_response(ptr: number, len: number, id: number) {
        const exports = requireExports(getExports)
        onResponse({ id: id >>> 0, head: readBytes(exports, ptr, len).slice() })
      },
      wb_write_queue_result(ptr: number, len: number) {
        const exports = requireExports(getExports)
        onQueueResult(readBytes(exports, ptr, len).slice())
      },
      wb_env_get(keyPtr: number, keyLen: number, outPtr: number, outLen: number) {
        const exports = requireExports(getExports)
        const key = readStr(exports, keyPtr, keyLen)
        const val = env ? lookupBinding(env, key) : undefined
        if (typeof val !== 'string') return -1
        return sendResult(outPtr, outLen, encoder.encode(val))
      },
      wb_start(
        opPtr: number,
        opLen: number,
        argsPtr: number,
        argsLen: number,
        bodyPtr: number,
        bodyLen: number,
      ) {
        const exports = requireExports(getExports)
        const args: unknown = JSON.parse(readStr(exports, argsPtr, argsLen))
        if (!isRecord(args)) throw new TypeError('Invalid host call arguments')
        const body = readBytes(exports, bodyPtr, bodyLen).slice()
        return calls.start(readStr(exports, opPtr, opLen), args, body)
      },
      wb_defer: (id: number) => calls.defer(id >>> 0),
      wb_event_is(kindPtr: number, kindLen: number, classPtr: number, classLen: number) {
        const exports = requireExports(getExports)
        const kind = readStr(exports, kindPtr, kindLen)
        const name = readStr(exports, classPtr, classLen)
        const own = kind === clients.event && (!name || name === invocation.className)
        if (own) clients.taken = true
        return Number(own)
      },
      wb_fail(ptr: number, len: number) {
        throw decodeFailure(readBytes(requireExports(getExports), ptr, len))
      },
      wb_random(ptr: number, len: number) {
        const random = new Uint8Array(Math.min(len >>> 0, 65_536))
        const bytes = readBytes(requireExports(getExports), ptr, len)
        for (let at = 0; at < bytes.length; at += random.length) {
          const chunk = random.subarray(0, bytes.length - at)
          bytes.set(crypto.getRandomValues(chunk), at)
        }
      },
    },
    {
      async wb_call(
        opPtr: number,
        opLen: number,
        argsPtr: number,
        argsLen: number,
        bodyPtr: number,
        bodyLen: number,
        outPtr: number,
        outLen: number,
      ) {
        const exports = requireExports(getExports)
        lastFailure = undefined
        try {
          const op = readStr(exports, opPtr, opLen)
          const args: unknown = JSON.parse(readStr(exports, argsPtr, argsLen))
          if (!isRecord(args)) return -1
          const result = await call(op, args, readBytes(exports, bodyPtr, bodyLen), outLen >>> 0)
          return sendResult(outPtr, outLen, result)
        } catch (error) {
          return refused(error)
        }
      },
      async wb_finish(id: number, outPtr: number, outLen: number) {
        lastFailure = undefined
        try {
          return sendResult(outPtr, outLen, await calls.finish(id >>> 0))
        } catch (error) {
          return refused(error)
        }
      },
      wb_sleep_ms: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      wb_kv_get: bindingImport(
        isKvNamespace,
        async (ns, key) => {
          const value = await ns.get(decodeWireText(key), { type: 'arrayBuffer' })
          if (value === null || value === undefined) return undefined
          return value instanceof Uint8Array ? value : new Uint8Array(value)
        },
        copyResult,
      ),
      wb_kv_put: (...args: Parameters<typeof kvPut>) => runKvWrite(kvPut(...args)),
      wb_kv_delete: (...args: Parameters<typeof kvDelete>) => runKvWrite(kvDelete(...args)),
      wb_kv_list: bindingImport(
        isKvNamespace,
        async (ns, bytes) => {
          const prefix = decodeWireText(bytes)
          const result = await ns.list(prefix ? { prefix } : undefined)
          return encoder.encode((result?.keys ?? []).map((key) => key.name).join('\n'))
        },
        copyResult,
      ),
      wb_d1_run: bindingImport(
        isD1Database,
        (db, request) => runD1(db, request, failed),
        sendResult,
      ),
      async wb_d1_exec_script(nsPtr: number, nsLen: number, scriptPtr: number, scriptLen: number) {
        const exports = requireExports(getExports)
        const script = readStr(exports, scriptPtr, scriptLen)
        const db = readBinding(exports, nsPtr, nsLen, isD1Database)
        if (!db || typeof db.exec !== 'function') return -2
        try {
          await db.exec(script)
          return 0
        } catch (err) {
          failed(err)
          return -10 - classifyD1Error(err)
        }
      },
      wb_fetch: fetchImport(false),
      wb_fetch_status: fetchImport(true),
      async wb_queue_send(
        nsPtr: number,
        nsLen: number,
        bodyPtr: number,
        bodyLen: number,
        delaySec: number | bigint,
      ) {
        const exports = requireExports(getExports)
        const queue = readBinding(exports, nsPtr, nsLen, isRecord)
        if (!hasMethod(queue, 'send')) return -2
        const delay = Number(delaySec)
        try {
          const body = readBytes(exports, bodyPtr, bodyLen).slice()
          await queue.send(body, {
            contentType: 'bytes',
            ...(delay > 0 && { delaySeconds: delay }),
          })
          return 0
        } catch (error) {
          return failed(error)
        }
      },
      wb_r2_call: bindingImport(
        isR2Bucket,
        (bucket, request) => runR2(bucket, request, invocation.streams),
        sendResult,
      ),
    },
  )
}

/** `wb_handle_queue_v8` is the event `queue`, and both fetch entries are the event `fetch`. */
function eventKind(exportName: string) {
  const kind = exportName.slice('wb_handle_'.length)
  if (kind === 'stream') return 'fetch'
  return kind === 'queue_v8' ? 'queue' : kind
}

function runWithBytes(
  wasmModule: WebAssembly.Module,
  invocation: Invocation,
  ctx: ExecutionContextLike | undefined,
  exportName: string,
  inputBytes: Uint8Array,
  producer?: BodyProducer,
): Promise<{
  capturedResponse: Uint8Array | null
  capturedQueueResult: Uint8Array | null
  rpcResult?: ReadableStream<Uint8Array> | Response
}> {
  let instanceExports: BloodWasmExports | null = null
  let capturedResponse: Uint8Array | null = null
  let rpcReply: RpcReply | undefined
  let capturedQueueResult: Uint8Array | null = null
  if (isRecord(ctx?.exports)) invocation.exports ??= ctx.exports
  const clients: EntryClients = { event: eventKind(exportName) }
  const imports = createImports(
    wasmModule,
    invocation,
    clients,
    ctx,
    exportName === 'wb_handle_task' ||
      exportName === 'wb_handle_rpc' ||
      exportName === 'wb_handle_object' ||
      exportName === 'wb_handle_workflow' ||
      exportName === 'wb_handle_workflow_step' ||
      exportName === 'wb_handle_workflow_rollback' ||
      producer !== undefined,
    producer,
    () => instanceExports,
    (response) => {
      if (capturedResponse !== null || rpcReply !== undefined) throw new Error('Multiple responses')
      if (response instanceof Uint8Array) capturedResponse = response
      else {
        if (exportName !== 'wb_handle_rpc') throw new Error('Not an RPC handler')
        rpcReply = response
      }
    },
    (bytes) => {
      capturedQueueResult = bytes
    },
  )

  return invocation.runEntry(async () => {
    const { exports } = await WebAssembly.instantiate(wasmModule, imports)
    checkBloodExports(exports)
    instanceExports = exports
    const allocSize = Math.max(1, inputBytes.byteLength)
    let ptr = 0
    let failure: Error | undefined
    try {
      if (isWasmFunction(exports.__wasm_call_ctors)) exports.__wasm_call_ctors()
      const fn = exports[exportName] ?? exports.wb_main
      if (!isWasmFunction(fn)) throw new Error(`wasm module does not export ${exportName}`)
      ptr = exports.blood_alloc(allocSize, 16) >>> 0
      if (!ptr) throw new Error('wasm allocation failed')
      new Uint8Array(exports.memory.buffer, ptr, inputBytes.byteLength).set(inputBytes)
      await WebAssembly.promising(fn)(ptr, inputBytes.byteLength)
      if (fn === exports.wb_main && !clients.taken)
        throw new Error(`wb_main has no handler for this ${clients.event} event`)
    } catch (err) {
      failure = formatTrap(exports, err)
    } finally {
      clients.spans?.dispose()
      clients.websockets?.dispose()
      clients.subscriptions?.dispose()
      if (ptr) {
        try {
          exports.blood_free(ptr, allocSize)
        } catch (err) {
          failure ??= formatTrap(exports, err)
        }
      }
    }

    if (failure) throw failure
    if (rpcReply)
      return {
        capturedResponse,
        capturedQueueResult,
        rpcResult: decodeRpcReply(rpcReply, invocation.streams),
      }
    return { capturedResponse, capturedQueueResult }
  }, producer?.signal)
}

function websocketResponse(
  wasmModule: WebAssembly.Module,
  env: WorkerEnv,
  upgrade: NonNullable<Invocation['upgrade']>,
): Response {
  if ('response' in upgrade) return upgrade.response
  return upgradeWebSocket(upgrade.headers, upgrade.initial, async (socket, bytes) => {
    const event = new Invocation(env)
    event.websocket = socket
    await runWithBytes(wasmModule, event, undefined, 'wb_handle_websocket', bytes)
  })
}

export function createPagesFunction(wasmModule: WebAssembly.Module) {
  const worker = createWorker(wasmModule)
  return (context: PagesContextLike): Promise<Response> => {
    const { env, request } = context
    if (!isRecord(env)) throw new TypeError('Invalid Pages environment')
    return worker.fetch(request, env, context)
  }
}

function honoExecutionContext(context: HonoContextLike) {
  try {
    return context.executionCtx
  } catch (error) {
    if (error instanceof Error && error.message === 'This context has no ExecutionContext')
      return undefined
    throw error
  }
}

export function createHonoMiddleware(wasmModule: WebAssembly.Module) {
  if (!handles(workerExports(wasmModule), 'wb_handle_hono'))
    throw new Error('Missing wb_handle_hono export')
  return async (context: HonoContextLike, next: () => Promise<void>): Promise<Response | void> => {
    const env = context.env ?? {}
    if (!isRecord(env)) throw new TypeError('Invalid Hono environment')
    const invocation = new Invocation(env)
    invocation.hono = { context, next, delegated: false }
    const response = await dispatchFetch(
      wasmModule,
      context.req.raw,
      invocation,
      honoExecutionContext(context),
      'wb_handle_hono',
    )
    return invocation.hono.delegated ? undefined : response
  }
}

async function dispatchFetch(
  wasmModule: WebAssembly.Module,
  request: Request,
  invocation: Invocation,
  ctx: ExecutionContextLike | undefined,
  entry: 'wb_handle_fetch' | 'wb_handle_stream' | 'wb_handle_durable' | 'wb_handle_hono',
  requestHeaders?: readonly string[],
): Promise<Response> {
  let reqBytes: Uint8Array
  try {
    reqBytes = await encodeRequest(
      request,
      entry === 'wb_handle_stream' || entry === 'wb_handle_hono',
      requestHeaders,
    )
  } catch (err) {
    console.warn('Unreadable request', err)
    return new Response(request.method === 'HEAD' ? null : 'Bad Request', { status: 400 })
  }
  invocation.request = request
  const result = Promise.withResolvers<Response>()
  invocation.publish = result.resolve
  const run = runWithBytes(wasmModule, invocation, ctx, entry, reqBytes)
  async function finish(): Promise<void> {
    try {
      const { capturedResponse } = await run
      if (invocation.hono?.delegated) {
        if (capturedResponse || invocation.upgrade || invocation.writer || invocation.responseBody)
          throw new Error('Conflicting middleware response')
        result.resolve(invocation.hono.context.res)
      } else if (invocation.upgrade) {
        if (capturedResponse) throw new Error('Conflicting upgrade response')
        result.resolve(websocketResponse(wasmModule, invocation.env, invocation.upgrade))
      } else if (invocation.writer) await invocation.writer.close()
      else if (capturedResponse)
        result.resolve(
          decodeResponse(capturedResponse, invocation.responseBody, request.method === 'HEAD'),
        )
      else throw new Error('worker returned no response')
    } catch (err) {
      if (invocation.responseBody) void invocation.responseBody.cancel(err).catch(() => undefined)
      if (invocation.writer) await invocation.writer.abort(err).catch(() => undefined)
      else if (invocation.passThrough || invocation.hono) result.reject(err)
      else result.resolve(internalErrorResponse(request, err))
    }
  }
  void finish()
  return result.promise
}

export interface DurableObjectStateLike extends ExecutionContextLike {
  readonly storage?: DurableStorageLike
  acceptWebSocket?(socket: WebSocket, tags?: string[]): void
  getWebSockets?(tag?: string): WebSocket[]
  getTags?(socket: WebSocket): string[]
  setWebSocketAutoResponse?(pair?: WebSocketRequestResponsePair): void
  getWebSocketAutoResponse?(): WebSocketRequestResponsePair | null
  getWebSocketAutoResponseTimestamp?(socket: WebSocket): Date | null
  blockConcurrencyWhile?<T>(run: () => Promise<T>): Promise<T>
  setHibernatableWebSocketEventTimeout?(timeoutMs?: number): void
  getHibernatableWebSocketEventTimeout?(): number | null
  readonly id: { toString(): string }
}

export type { DurableAlarmInfoLike } from './durable.ts'

type WorkflowStepExport = 'wb_handle_workflow_step' | 'wb_handle_workflow_rollback'

async function runJsonEntry(
  wasmModule: WebAssembly.Module,
  invocation: Invocation,
  ctx: ExecutionContextLike | undefined,
  name: 'wb_handle_workflow' | 'wb_handle_object' | WorkflowStepExport,
  input: unknown,
): Promise<JsonValue> {
  const { capturedResponse } = await runWithBytes(
    wasmModule,
    invocation,
    ctx,
    name,
    encodeRpcJson(input),
  )
  if (!capturedResponse) throw new Error(`Missing ${name} result`)
  return decodeRpcJson(capturedResponse)
}

export type { WorkflowEventLike, WorkflowStepLike, WorkflowStepContextLike } from './workflow.ts'

function workflowStepEntry(
  wasmModule: WebAssembly.Module,
  entry: WorkflowStepExport,
  className?: string,
) {
  return (
    input: unknown,
    context: WorkflowStepContextLike,
    env: WorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<JsonValue> => {
    const { name, count } = context.step
    return runJsonEntry(wasmModule, new Invocation(env, className), ctx, entry, {
      name,
      count,
      attempt: context.attempt,
      input,
    })
  }
}

export function createWorkflowStep(wasmModule: WebAssembly.Module) {
  if (!handles(workerExports(wasmModule), 'wb_handle_workflow_step'))
    throw new Error('Missing wb_handle_workflow_step export')
  return workflowStepEntry(wasmModule, 'wb_handle_workflow_step')
}

export function createWorkflow(wasmModule: WebAssembly.Module, className?: string) {
  const names = workerExports(wasmModule)
  if (!handles(names, 'wb_handle_workflow')) throw new Error('Missing wb_handle_workflow export')
  const execute = handles(names, 'wb_handle_workflow_step')
    ? workflowStepEntry(wasmModule, 'wb_handle_workflow_step', className)
    : undefined
  // A step with a rollback handler asks the platform to keep its state, so `wb_main` does not imply one.
  const rollback = names.has('wb_handle_workflow_rollback')
    ? workflowStepEntry(wasmModule, 'wb_handle_workflow_rollback', className)
    : undefined
  return async (
    event: WorkflowEventLike,
    step: WorkflowStepLike,
    env: WorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<JsonValue> => {
    const invocation = new Invocation(env, className)
    invocation.workflow = {
      step,
      execute: execute && ((input, context) => execute(input, context, env, ctx)),
      rollback: rollback && ((input, context) => rollback(input, context, env, ctx)),
    }
    return runJsonEntry(wasmModule, invocation, ctx, 'wb_handle_workflow', workflowEvent(event))
  }
}

export function createRpcHandler(wasmModule: WebAssembly.Module) {
  if (!handles(workerExports(wasmModule), 'wb_handle_rpc'))
    throw new Error('Missing wb_handle_rpc export')
  return async (
    input: unknown,
    env: WorkerEnv,
    ctx: ExecutionContextLike | DurableObjectStateLike,
    body?: ReadableStream<Uint8Array>,
  ): Promise<unknown> => {
    const invocation = new Invocation(env)
    if ('storage' in ctx && 'id' in ctx) invocation.durable = ctx
    if (body !== undefined) {
      if (!isBodyStream(body)) throw new TypeError('Invalid RPC stream')
      invocation.rpcInput = invocation.streams.add(body)
    }
    let payload: Uint8Array
    try {
      payload = encodeRpcJson(input)
    } catch (error) {
      invocation.streams.dispose()
      throw error
    }
    const { capturedResponse, rpcResult } = await runWithBytes(
      wasmModule,
      invocation,
      ctx,
      'wb_handle_rpc',
      payload,
    )
    if (rpcResult) return rpcResult
    if (!capturedResponse) throw new Error('Missing wb_handle_rpc result')
    return decodeRpcJson(capturedResponse)
  }
}

export function createDurableObjectWebSocket(wasmModule: WebAssembly.Module, className?: string) {
  if (!handles(workerExports(wasmModule), 'wb_handle_websocket'))
    throw new Error('Missing wb_handle_websocket export')
  const dispatch = async (
    socket: WebSocket,
    bytes: Uint8Array,
    env: WorkerEnv,
    state: DurableObjectStateLike,
  ) => {
    const invocation = new Invocation(env, className)
    invocation.durable = state
    invocation.websocket = new WebSocketConnection(socket, state)
    await runWithBytes(wasmModule, invocation, state, 'wb_handle_websocket', bytes)
  }
  return {
    message(
      socket: WebSocket,
      data: string | ArrayBuffer,
      env: WorkerEnv,
      state: DurableObjectStateLike,
    ) {
      return dispatch(socket, webSocketMessageFrame(data), env, state)
    },
    close(
      socket: WebSocket,
      code: number,
      reason: string,
      wasClean: boolean,
      env: WorkerEnv,
      state: DurableObjectStateLike,
    ) {
      return dispatch(socket, webSocketCloseFrame(socket, code, reason, wasClean), env, state)
    },
    error(socket: WebSocket, env: WorkerEnv, state: DurableObjectStateLike) {
      return dispatch(socket, Uint8Array.of(3), env, state)
    },
  }
}

export function createDurableObjectAlarm(wasmModule: WebAssembly.Module) {
  if (!handles(workerExports(wasmModule), 'wb_handle_alarm'))
    throw new Error('Missing wb_handle_alarm export')
  return async (
    info: DurableAlarmInfoLike | undefined,
    env: WorkerEnv,
    state: DurableObjectStateLike,
  ): Promise<void> => {
    const bytes = encodeDurableAlarm(info)
    const invocation = new Invocation(env)
    invocation.durable = state
    await runWithBytes(wasmModule, invocation, state, 'wb_handle_alarm', bytes)
  }
}

export function createDurableObjectFetch(wasmModule: WebAssembly.Module, className?: string) {
  if (!handles(workerExports(wasmModule), 'wb_handle_durable'))
    throw new Error('Missing wb_handle_durable export')
  return (request: Request, env: WorkerEnv, state: DurableObjectStateLike): Promise<Response> => {
    const invocation = new Invocation(env, className)
    invocation.durable = state
    return dispatchFetch(wasmModule, request, invocation, state, 'wb_handle_durable')
  }
}

export interface ClassSpec {
  readonly name: string
  readonly ops: readonly string[]
}

interface ClassInstance<Ctx> {
  readonly ctx: Ctx
  readonly env: WorkerEnv
}

type ClassBase<Ctx> = new (ctx: Ctx, env: WorkerEnv) => ClassInstance<Ctx>

async function callObject(
  wasmModule: WebAssembly.Module,
  { ctx, env }: ClassInstance<ExecutionContextLike | DurableObjectStateLike>,
  name: string,
  op: string,
  args: readonly unknown[],
): Promise<JsonValue> {
  const invocation = new Invocation(env, name)
  if ('storage' in ctx && 'id' in ctx) invocation.durable = ctx
  return runJsonEntry(wasmModule, invocation, ctx, 'wb_handle_object', { class: name, op, args })
}

/** RPC reaches only methods on a prototype, so each operation becomes one. */
function addOperations(
  wasmModule: WebAssembly.Module,
  target: new (...args: never[]) => ClassInstance<ExecutionContextLike>,
  { name, ops }: ClassSpec,
) {
  for (const op of ops) {
    if (op === 'init') continue
    Object.defineProperty(target.prototype, op, {
      value(this: ClassInstance<ExecutionContextLike>, ...args: unknown[]) {
        return callObject(wasmModule, this, name, op, op === 'alarm' ? [] : args)
      },
    })
  }
}

/** The JavaScript class of a `@derive(workers.DurableObject)` service. */
export function DurableObjectClass(
  wasmModule: WebAssembly.Module,
  Base: ClassBase<DurableObjectStateLike>,
  spec: ClassSpec,
) {
  const names = workerExports(wasmModule)
  const fetchObject = handles(names, 'wb_handle_durable')
    ? createDurableObjectFetch(wasmModule, spec.name)
    : undefined
  const sockets = handles(names, 'wb_handle_websocket')
    ? createDurableObjectWebSocket(wasmModule, spec.name)
    : undefined
  class BloodObject extends Base {
    constructor(ctx: DurableObjectStateLike, env: WorkerEnv) {
      super(ctx, env)
      if (spec.ops.includes('init'))
        void ctx.blockConcurrencyWhile?.(() => callObject(wasmModule, this, spec.name, 'init', []))
    }

    async fetch(request: Request): Promise<Response> {
      if (!fetchObject) throw new TypeError(`${spec.name} does not handle fetch`)
      return fetchObject(request, this.env, this.ctx)
    }

    async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
      await sockets?.message(socket, data, this.env, this.ctx)
    }

    async webSocketClose(
      socket: WebSocket,
      code: number,
      reason: string,
      clean: boolean,
    ): Promise<void> {
      await sockets?.close(socket, code, reason, clean, this.env, this.ctx)
    }

    async webSocketError(socket: WebSocket): Promise<void> {
      await sockets?.error(socket, this.env, this.ctx)
    }
  }
  addOperations(wasmModule, BloodObject, spec)
  return BloodObject
}

/** The JavaScript class of a `@derive(workers.Entrypoint)` service. */
export function WorkerEntrypointClass(
  wasmModule: WebAssembly.Module,
  Base: ClassBase<ExecutionContextLike>,
  spec: ClassSpec,
) {
  class BloodEntrypoint extends Base {}
  addOperations(wasmModule, BloodEntrypoint, spec)
  return BloodEntrypoint
}

/** The JavaScript class of a `@derive(workers.Workflow)` service. */
export function WorkflowEntrypointClass(
  wasmModule: WebAssembly.Module,
  Base: ClassBase<ExecutionContextLike>,
  spec: ClassSpec,
) {
  const run = createWorkflow(wasmModule, spec.name)
  return class BloodWorkflow extends Base {
    run(event: WorkflowEventLike, step: WorkflowStepLike): Promise<JsonValue> {
      return run(event, step, this.env, this.ctx)
    }
  }
}

/** `wb_main` stands in for any entry the module does not export by name. */
function handles(names: ReadonlySet<string>, name: string) {
  return names.has(name) || names.has('wb_main')
}

function workerExports(wasmModule: WebAssembly.Module) {
  if (typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') {
    throw new Error(
      'JSPI (WebAssembly.Suspending / WebAssembly.promising) is required. Use Cloudflare Workers (workerd) or Node.js 24+.',
    )
  }

  return new Set(
    WebAssembly.Module.exports(wasmModule)
      .filter((item) => item.kind === 'function')
      .map(({ name }) => name),
  )
}

export interface WorkerOptions {
  /** The request headers that `fetch` passes to Blood. Every one of them when left out. */
  readonly requestHeaders?: readonly string[]
}

export function createWorker(
  wasmModule: WebAssembly.Module,
  options: WorkerOptions = {},
): EmailWorkerHandler {
  const names = workerExports(wasmModule)
  const streaming =
    names.has('wb_handle_stream') || (names.has('wb_main') && !names.has('wb_handle_fetch'))
  const byReference = names.has('wb_handle_queue_v8')
  return {
    ...(handles(names, 'wb_handle_connect') && {
      async connect(socket: Socket, env: WorkerEnv, ctx?: ExecutionContextLike) {
        const invocation = new Invocation(env)
        invocation.sockets = new Sockets()
        await invocation.sockets.accept(socket, (bytes) =>
          runWithBytes(wasmModule, invocation, ctx, 'wb_handle_connect', bytes),
        )
      },
    }),
    async email(message, env, ctx) {
      const invocation = new Invocation(env)
      const email = new EmailDelivery(message)
      invocation.email = email
      await runWithBytes(wasmModule, invocation, ctx, 'wb_handle_email', email.envelope)
      await email.finish()
    },
    async tail(events, env, ctx) {
      for (const { eventTimestamp, cpuTime, wallTime } of events) {
        if (eventTimestamp !== null && !isUnsigned(eventTimestamp))
          throw new TypeError('Invalid tail event timestamp')
        for (const time of [cpuTime, wallTime]) {
          if (!optionalU32(time)) throw new TypeError('Invalid tail execution time')
        }
      }
      await runWithBytes(wasmModule, new Invocation(env), ctx, 'wb_handle_tail', json(events))
    },
    async scheduled(event, env, ctx) {
      if (!isUnsigned(event.scheduledTime) || typeof event.cron !== 'string')
        throw new TypeError('Invalid scheduled event')
      const invocation = new Invocation(env)
      invocation.noRetry = event.noRetry?.bind(event)
      await runWithBytes(
        wasmModule,
        invocation,
        ctx,
        'wb_handle_scheduled',
        json({ cron: event.cron, scheduled_time_ms: event.scheduledTime }),
      )
    },
    fetch(request, env, ctx) {
      return dispatchFetch(
        wasmModule,
        request,
        new Invocation(env),
        ctx,
        streaming ? 'wb_handle_stream' : 'wb_handle_fetch',
        options.requestHeaders,
      )
    },

    async queue(batch, env, ctx) {
      const { bytes, delivery } = prepareQueueBatch(batch, byReference)
      const invocation = new Invocation(env)
      invocation.queue = delivery
      const { capturedQueueResult } = await runWithBytes(
        wasmModule,
        invocation,
        ctx,
        byReference ? 'wb_handle_queue_v8' : 'wb_handle_queue',
        bytes,
      )
      if (!capturedQueueResult) {
        if (delivery.handled) return
        if (!delivery.disposed.size) throw new Error('worker returned no queue dispositions')
        if (delivery.disposed.size !== delivery.byId.size)
          throw new Error('Incomplete queue dispositions')
        return
      }
      if (delivery.handled || delivery.disposed.size) {
        throw new Error('Conflicting queue dispositions')
      }
      const dispositions = decodeQueueResults(capturedQueueResult)
      applyQueueDispositions(batch, dispositions)
    },
  }
}
