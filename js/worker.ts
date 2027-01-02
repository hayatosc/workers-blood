// Cloudflare Workers JSPI bridge for Blood `wasm32-unknown-unknown` modules.
//
// Each event instantiates a fresh Wasm instance so traps and JSPI suspension
// frames never leak across invocations. Uses standardized JSPI (`WebAssembly.Suspending`
// and `WebAssembly.promising`), supported by Cloudflare `workerd` and Node 24+.

import {
  encodeRequest,
  decodeResponse,
  decodeRequest,
  decodeWireText,
  encodeResponse,
  generatedBodyStream,
  startResponse,
  streamWriter,
} from './abi.ts'
import {
  encodeActiveSpanContext,
  encodePlainJson,
  Invocation,
  TraceSpans,
  type TracingLike,
  isBodyStream,
  isRecord,
  json,
  MissingBinding,
  spanFields,
} from './invocation.ts'
import {
  RpcStub,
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
import { EmailDelivery, sendEmail, type EmailMessageLike } from './email.ts'
import { runAiCall } from './ai.ts'
import { runImagesCall, runVideoCall, transformMedia } from './images.ts'
import { htmlAttribute, htmlText, rewriteHtml } from './html.ts'
import { runFetchCall, runHonoCall } from './fetch.ts'
import { runKvCall } from './kv.ts'
import { runCacheCall } from './cache.ts'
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
  QUEUE_MAX_DELAY_SEC,
  QUEUE_MESSAGE_MAX_BYTES,
  runQueueCall,
  decodeQueueResults,
  prepareQueueBatch,
  type QueueBatchLike,
} from './queue.ts'
import { runR2Call, runR2, type R2BucketLike } from './r2.ts'
import { runAnalyticsCall, sendPipeline } from './analytics.ts'
import { formatTrap, type BloodTrapExports } from './trap.ts'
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
  webSocketCloseFrame,
} from './websocket.ts'

export type WorkerEnv = Record<string, unknown>

export interface ExecutionContextLike {
  readonly tracing?: TracingLike
  readonly props?: unknown
  readonly exports?: unknown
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

interface BloodWasmExports extends BloodTrapExports {
  memory: WebAssembly.Memory
  blood_alloc(size: number, align: number): number
  blood_free(ptr: number, size: number): void
  __wasm_call_ctors?: () => void
  rawExports: WebAssembly.Exports
}

interface KvNamespaceLike {
  get(
    key: string,
    opts: { type: 'arrayBuffer' },
  ): Promise<ArrayBuffer | Uint8Array | null | undefined>
  put(key: string, value: Uint8Array, opts?: { expirationTtl: number }): Promise<void>
  delete(key: string): Promise<void>
  list(opts?: { prefix: string }): Promise<{ keys?: Array<{ name: string }> }>
}

interface QueueProducerLike {
  send(body: Uint8Array, opts: { contentType: 'bytes'; delaySeconds?: number }): Promise<void>
}

function isAllocFn(
  value: WebAssembly.ExportValue | undefined,
): value is (size: number, align: number) => number {
  return typeof value === 'function'
}

function isFreeFn(
  value: WebAssembly.ExportValue | undefined,
): value is (ptr: number, size: number) => void {
  return typeof value === 'function'
}

function isVoidFn(value: WebAssembly.ExportValue | undefined): value is () => void {
  return typeof value === 'function'
}

function isPtrFn(value: WebAssembly.ExportValue | undefined): value is () => number {
  return typeof value === 'function'
}

function isEntryFn(
  value: WebAssembly.ExportValue | undefined,
): value is (p: number, len: number) => void {
  return typeof value === 'function'
}

function parseBloodExports(exports: WebAssembly.Exports): BloodWasmExports {
  const { memory, blood_alloc, blood_free, __wasm_call_ctors, __blood_last_trap_ptr } = exports
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('wasm module does not export memory')
  }
  if (!isAllocFn(blood_alloc)) {
    throw new Error('wasm module does not export blood_alloc')
  }
  if (!isFreeFn(blood_free)) {
    throw new Error('wasm module does not export blood_free')
  }
  return {
    memory,
    blood_alloc,
    blood_free,
    __wasm_call_ctors: isVoidFn(__wasm_call_ctors) ? __wasm_call_ctors : undefined,
    __blood_last_trap_ptr: isPtrFn(__blood_last_trap_ptr) ? __blood_last_trap_ptr : undefined,
    rawExports: exports,
  }
}

function isKvNamespace(value: unknown): value is KvNamespaceLike {
  return (
    isRecord(value) &&
    typeof value.get === 'function' &&
    typeof value.put === 'function' &&
    typeof value.delete === 'function' &&
    typeof value.list === 'function'
  )
}

function getKvNamespace(env: WorkerEnv, name: string): KvNamespaceLike | undefined {
  const value = env[name]
  return isKvNamespace(value) ? value : undefined
}

function isD1Database(value: unknown): value is D1DatabaseLike {
  return isRecord(value) && typeof value.prepare === 'function'
}

function getD1Database(env: WorkerEnv, name: string): D1DatabaseLike | undefined {
  const value = env[name]
  return isD1Database(value) ? value : undefined
}

function isQueueProducer(value: unknown): value is QueueProducerLike {
  return isRecord(value) && typeof value.send === 'function'
}

function getQueueProducer(env: WorkerEnv, name: string): QueueProducerLike | undefined {
  const value = env[name]
  return isQueueProducer(value) ? value : undefined
}

function isR2Bucket(value: unknown): value is R2BucketLike {
  return isRecord(value) && typeof value.get === 'function'
}

function getR2Bucket(env: WorkerEnv, name: string): R2BucketLike | undefined {
  const value = env[name]
  return isR2Bucket(value) ? value : undefined
}

function suspending(fn: (...args: never[]) => Promise<unknown>): WebAssembly.Suspending {
  return new WebAssembly.Suspending(fn)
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
  spans?: TraceSpans
  websockets?: WebSocketClients
  subscriptions?: WorkflowSubscriptions
}

interface BodyProducer {
  writer: ReturnType<typeof streamWriter>
  signal: AbortSignal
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
  let lastTimeNs = 0n
  const sendResult = (outPtr: number, outLen: number, data: Uint8Array): number => {
    const rc = writeOut(requireExports(getExports), outPtr, outLen, data)
    pending = rc < -2 ? data : undefined
    return rc
  }
  const call = async (
    op: string,
    args: Record<string, unknown>,
    wasmBody: Uint8Array,
    capacity: number,
  ): Promise<Uint8Array> => {
    if (invocation.upgrade && op.startsWith('response.')) throw new Error('Already upgraded')
    if (invocation.hono?.delegated && op.startsWith('response.'))
      throw new Error('Response already delegated')
    if (background && (op.startsWith('response.') || op === 'context.pass'))
      throw new Error('Not a foreground fetch')
    const group = op.split('.', 1)[0]
    switch (group) {
      case 'hono':
        if (background) throw new Error('Not a foreground middleware')
        return runHonoCall(op, args, wasmBody, invocation)
      case 'fetch':
        return runFetchCall(op, args, wasmBody, invocation)
      case 'cache':
        return runCacheCall(op, args, wasmBody, invocation, defer)
      case 'd1':
        return runD1Call(op, args, wasmBody, invocation)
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
          )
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
          if (!isEntryFn(requireExports(getExports).rawExports.wb_handle_websocket))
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
            isRecord(data) && Object.hasOwn(data, name) ? (data[name] ?? null) : null,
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
        if (!ctx?.passThroughOnException || !invocation.request)
          throw new Error('Missing fetch context')
        ctx.passThroughOnException()
        invocation.passThrough = true
        break
      case 'body.generate': {
        if (!isEntryFn(requireExports(getExports).rawExports.wb_handle_body))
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
        if (!isEntryFn(requireExports(getExports).rawExports.wb_handle_task))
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
  const fetchImport = (withStatus: boolean) =>
    suspending(async (reqPtr: number, reqLen: number, outPtr: number, outLen: number) => {
      const exports = requireExports(getExports)
      const reqBytes = readBytes(exports, reqPtr, reqLen)
      try {
        const resp = await globalThis.fetch(decodeRequest(reqBytes))
        const out = await encodeResponse(resp, undefined, withStatus ? resp.statusText : '')
        return sendResult(outPtr, outLen, out)
      } catch {
        return -1
      }
    })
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

  return {
    env: {
      wb_call: suspending(
        async (
          opPtr: number,
          opLen: number,
          argsPtr: number,
          argsLen: number,
          bodyPtr: number,
          bodyLen: number,
          outPtr: number,
          outLen: number,
        ) => {
          const exports = requireExports(getExports)
          try {
            const op = readStr(exports, opPtr, opLen)
            const args: unknown = JSON.parse(readStr(exports, argsPtr, argsLen))
            if (!isRecord(args)) return -1
            const result = await call(op, args, readBytes(exports, bodyPtr, bodyLen), outLen >>> 0)
            return sendResult(outPtr, outLen, result)
          } catch (error) {
            if (error instanceof MissingBinding) return -2
            if (error instanceof DOMException && error.name === 'TimeoutError') return -3
            return -1
          }
        },
      ),
      wb_take_result(outPtr: number, outLen: number) {
        const data = pending
        pending = undefined
        return data ? writeOut(requireExports(getExports), outPtr, outLen, data) : -1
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
      wb_sleep_ms: suspending(
        (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      ),
      wb_span_context(outPtr: number, outLen: number) {
        try {
          const data = encodeActiveSpanContext(ctx?.tracing)
          return data ? writeOut(requireExports(getExports), outPtr, outLen, data) : 0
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
        const val = env ? env[key] : undefined
        if (typeof val !== 'string') return -1
        return sendResult(outPtr, outLen, encoder.encode(val))
      },

      wb_kv_get: suspending(
        async (
          nsPtr: number,
          nsLen: number,
          keyPtr: number,
          keyLen: number,
          outPtr: number,
          outLen: number,
        ) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const key = readStr(exports, keyPtr, keyLen)
          const ns = getKvNamespace(env, nsName)
          if (!ns) return -2
          const val = await ns.get(key, { type: 'arrayBuffer' })
          if (val === null || val === undefined) return -1
          const bytes = val instanceof Uint8Array ? val : new Uint8Array(val)
          return writeOut(requireExports(getExports), outPtr, outLen, bytes)
        },
      ),

      wb_kv_put: suspending(
        async (
          nsPtr: number,
          nsLen: number,
          keyPtr: number,
          keyLen: number,
          valPtr: number,
          valLen: number,
          ttlSec: number | bigint,
        ) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const key = readStr(exports, keyPtr, keyLen)
          const value = readBytes(exports, valPtr, valLen).slice()
          const ns = getKvNamespace(env, nsName)
          if (!ns) return -2
          const ttl = Number(ttlSec)
          const opts = ttl > 0 ? { expirationTtl: ttl } : undefined
          await ns.put(key, value, opts)
          return 0
        },
      ),

      wb_kv_delete: suspending(
        async (nsPtr: number, nsLen: number, keyPtr: number, keyLen: number) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const key = readStr(exports, keyPtr, keyLen)
          const ns = getKvNamespace(env, nsName)
          if (!ns) return -2
          await ns.delete(key)
          return 0
        },
      ),

      wb_kv_list: suspending(
        async (
          nsPtr: number,
          nsLen: number,
          prefixPtr: number,
          prefixLen: number,
          outPtr: number,
          outLen: number,
        ) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const prefix = readStr(exports, prefixPtr, prefixLen)
          const ns = getKvNamespace(env, nsName)
          if (!ns) return -2
          const res = await ns.list(prefix ? { prefix } : undefined)
          const names = (res?.keys ?? []).map((k) => k.name).join('\n')
          return writeOut(requireExports(getExports), outPtr, outLen, encoder.encode(names))
        },
      ),

      wb_d1_run: suspending(
        async (
          nsPtr: number,
          nsLen: number,
          reqPtr: number,
          reqLen: number,
          outPtr: number,
          outLen: number,
        ) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const db = getD1Database(env, nsName)
          if (!db) return -2
          const out = await runD1(db, readBytes(exports, reqPtr, reqLen))
          return sendResult(outPtr, outLen, out)
        },
      ),

      wb_d1_exec_script: suspending(
        async (nsPtr: number, nsLen: number, scriptPtr: number, scriptLen: number) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const script = readStr(exports, scriptPtr, scriptLen)
          const db = getD1Database(env, nsName)
          if (!db || typeof db.exec !== 'function') return -2
          try {
            await db.exec(script)
            return 0
          } catch (err) {
            return -10 - classifyD1Error(err)
          }
        },
      ),

      wb_fetch: fetchImport(false),
      wb_fetch_status: fetchImport(true),

      wb_ctx_wait_until_fetch(reqPtr: number, reqLen: number) {
        const exports = requireExports(getExports)
        const reqBytes = readBytes(exports, reqPtr, reqLen)
        try {
          const req = decodeRequest(reqBytes)
          return defer(async () => {
            const response = await globalThis.fetch(req)
            await response.body?.cancel()
          })
        } catch {
          return -1
        }
      },

      wb_ctx_wait_until_kv_put(
        nsPtr: number,
        nsLen: number,
        keyPtr: number,
        keyLen: number,
        valPtr: number,
        valLen: number,
        ttlSec: number | bigint,
      ) {
        const exports = requireExports(getExports)
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const value = readBytes(exports, valPtr, valLen).slice()
        const ns = getKvNamespace(env, nsName)
        if (!ns) return -2
        const ttl = Number(ttlSec)
        const opts = ttl > 0 ? { expirationTtl: ttl } : undefined
        return defer(() => ns.put(key, value, opts))
      },

      wb_ctx_wait_until_kv_delete(nsPtr: number, nsLen: number, keyPtr: number, keyLen: number) {
        const exports = requireExports(getExports)
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const ns = getKvNamespace(env, nsName)
        if (!ns) return -2
        return defer(() => ns.delete(key))
      },

      wb_queue_send: suspending(
        async (
          nsPtr: number,
          nsLen: number,
          bodyPtr: number,
          bodyLen: number,
          delaySec: number | bigint,
        ) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const q = getQueueProducer(env, nsName)
          if (!q) return -2
          const delay = Number(delaySec)
          if (
            bodyLen < 0 ||
            bodyLen > QUEUE_MESSAGE_MAX_BYTES ||
            delay < 0 ||
            delay > QUEUE_MAX_DELAY_SEC
          )
            return -1
          try {
            const body = readBytes(exports, bodyPtr, bodyLen).slice()
            await q.send(
              body,
              delay > 0 ? { contentType: 'bytes', delaySeconds: delay } : { contentType: 'bytes' },
            )
            return 0
          } catch {
            return -1
          }
        },
      ),

      wb_r2_call: suspending(
        async (
          nsPtr: number,
          nsLen: number,
          reqPtr: number,
          reqLen: number,
          outPtr: number,
          outLen: number,
        ) => {
          const exports = requireExports(getExports)
          const nsName = readStr(exports, nsPtr, nsLen)
          const bucket = getR2Bucket(env, nsName)
          if (!bucket) return -2
          const out = await runR2(bucket, readBytes(exports, reqPtr, reqLen), invocation.streams)
          return sendResult(outPtr, outLen, out)
        },
      ),
    },
  }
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
  const clients: EntryClients = {}
  const imports = createImports(
    wasmModule,
    invocation,
    clients,
    ctx,
    exportName === 'wb_handle_task' ||
      exportName === 'wb_handle_rpc' ||
      exportName === 'wb_handle_workflow' ||
      exportName === 'wb_handle_workflow_step' ||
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
    const instance = await WebAssembly.instantiate(wasmModule, imports)
    instanceExports = parseBloodExports(instance.exports)

    if (instanceExports.__wasm_call_ctors) {
      instanceExports.__wasm_call_ctors()
    }

    const fn = instanceExports.rawExports[exportName]
    if (!isEntryFn(fn)) {
      throw new Error(`wasm module does not export ${exportName}`)
    }

    const allocSize = Math.max(1, inputBytes.byteLength)
    const ptr = instanceExports.blood_alloc(allocSize, 16) >>> 0
    if (ptr === 0) {
      throw new Error('wasm allocation failed')
    }
    new Uint8Array(instanceExports.memory.buffer, ptr, inputBytes.byteLength).set(inputBytes)

    const entry = WebAssembly.promising(fn)
    let failure: Error | undefined
    try {
      await entry(ptr, inputBytes.byteLength)
    } catch (err) {
      failure = formatTrap(instanceExports, err)
    } finally {
      clients.spans?.dispose()
      clients.websockets?.dispose()
      clients.subscriptions?.dispose()
      try {
        instanceExports.blood_free(ptr, allocSize)
      } catch (err) {
        failure ??= formatTrap(instanceExports, err)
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
  if (!workerExports(wasmModule).has('wb_handle_hono'))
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
): Promise<Response> {
  let reqBytes: Uint8Array
  try {
    reqBytes = await encodeRequest(
      request,
      entry === 'wb_handle_stream' || entry === 'wb_handle_hono',
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return new Response(request.method === 'HEAD' ? null : `failed to encode request: ${msg}`, {
      status: 400,
    })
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
      else {
        console.error(err)
        result.resolve(
          new Response(
            request.method === 'HEAD' ? null : err instanceof Error ? err.message : String(err),
            { status: 500 },
          ),
        )
      }
    }
  }
  void finish()
  return result.promise
}

export interface DurableObjectStateLike extends ExecutionContextLike {
  readonly storage?: DurableStorageLike
  acceptWebSocket?(socket: WebSocket, tags?: string[]): void
  getWebSockets?(tag?: string): Pick<WebSocket, 'readyState' | 'send'>[]
  getTags?(socket: WebSocket): string[]
  setWebSocketAutoResponse?(pair?: WebSocketRequestResponsePair): void
  getWebSocketAutoResponse?(): WebSocketRequestResponsePair | null
  getWebSocketAutoResponseTimestamp?(socket: WebSocket): Date | null
  setHibernatableWebSocketEventTimeout?(timeoutMs?: number): void
  getHibernatableWebSocketEventTimeout?(): number | null
  readonly id: { toString(): string }
}

export type { DurableAlarmInfoLike } from './durable.ts'

async function runJsonEntry(
  wasmModule: WebAssembly.Module,
  invocation: Invocation,
  ctx: ExecutionContextLike | undefined,
  name: 'wb_handle_workflow' | 'wb_handle_workflow_step',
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

export function createWorkflowStep(wasmModule: WebAssembly.Module) {
  if (!workerExports(wasmModule).has('wb_handle_workflow_step'))
    throw new Error('Missing wb_handle_workflow_step export')
  return (
    input: unknown,
    context: WorkflowStepContextLike,
    env: WorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<JsonValue> => {
    const { name, count } = context.step
    return runJsonEntry(wasmModule, new Invocation(env), ctx, 'wb_handle_workflow_step', {
      name,
      count,
      attempt: context.attempt,
      input,
    })
  }
}

export function createWorkflow(wasmModule: WebAssembly.Module) {
  const names = workerExports(wasmModule)
  if (!names.has('wb_handle_workflow')) throw new Error('Missing wb_handle_workflow export')
  const execute = names.has('wb_handle_workflow_step') ? createWorkflowStep(wasmModule) : undefined
  return async (
    event: WorkflowEventLike,
    step: WorkflowStepLike,
    env: WorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<JsonValue> => {
    const invocation = new Invocation(env)
    invocation.workflow = {
      step,
      execute: execute && ((input, context) => execute(input, context, env, ctx)),
    }
    return runJsonEntry(wasmModule, invocation, ctx, 'wb_handle_workflow', workflowEvent(event))
  }
}

export function createRpcHandler(wasmModule: WebAssembly.Module) {
  if (!workerExports(wasmModule).has('wb_handle_rpc'))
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

export function createDurableObjectWebSocket(wasmModule: WebAssembly.Module) {
  if (!workerExports(wasmModule).has('wb_handle_websocket'))
    throw new Error('Missing wb_handle_websocket export')
  const dispatch = async (
    socket: WebSocket,
    bytes: Uint8Array,
    env: WorkerEnv,
    state: DurableObjectStateLike,
  ) => {
    const invocation = new Invocation(env)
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
  if (!workerExports(wasmModule).has('wb_handle_alarm'))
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

export function createDurableObjectFetch(wasmModule: WebAssembly.Module) {
  if (!workerExports(wasmModule).has('wb_handle_durable'))
    throw new Error('Missing wb_handle_durable export')
  return (request: Request, env: WorkerEnv, state: DurableObjectStateLike): Promise<Response> => {
    const invocation = new Invocation(env)
    invocation.durable = state
    return dispatchFetch(wasmModule, request, invocation, state, 'wb_handle_durable')
  }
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

export function createWorker(wasmModule: WebAssembly.Module): EmailWorkerHandler {
  const names = workerExports(wasmModule)
  const streaming = names.has('wb_handle_stream')
  const byReference = names.has('wb_handle_queue_v8')
  return {
    ...(names.has('wb_handle_connect') && {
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
        if (
          eventTimestamp !== null &&
          (!Number.isSafeInteger(eventTimestamp) || eventTimestamp < 0)
        )
          throw new TypeError('Invalid tail event timestamp')
        for (const time of [cpuTime, wallTime]) {
          if (time !== undefined && (!Number.isInteger(time) || time < 0 || time > 0xffff_ffff))
            throw new TypeError('Invalid tail execution time')
        }
      }
      await runWithBytes(wasmModule, new Invocation(env), ctx, 'wb_handle_tail', json(events))
    },
    async scheduled(event, env, ctx) {
      if (
        !Number.isSafeInteger(event.scheduledTime) ||
        event.scheduledTime < 0 ||
        typeof event.cron !== 'string'
      )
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
