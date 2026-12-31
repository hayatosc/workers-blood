// Cloudflare Workers JSPI bridge for Blood `wasm32-unknown-unknown` modules.
//
// Each `fetch` / `queue` call instantiates a fresh Wasm instance so traps and JSPI suspension
// frames never leak across invocations. Uses standardized JSPI (`WebAssembly.Suspending`
// and `WebAssembly.promising`), supported by Cloudflare `workerd` and Node 24+.

import { encodeRequest, decodeResponse, decodeRequest, encodeResponse } from './abi.ts'
import { classifyD1Error, runD1, type D1DatabaseLike } from './d1.ts'
import {
  applyQueueDispositions,
  decodeQueueResults,
  encodeQueueBatch,
  type QueueBatchLike,
} from './queue.ts'
import { runR2, type R2BucketLike } from './r2.ts'
import { formatTrap, type BloodTrapExports } from './trap.ts'

export type WorkerEnv = Record<string, unknown>

export interface ExecutionContextLike {
  waitUntil?(promise: Promise<unknown>): void
}

export interface WorkerHandler {
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<Response>
  queue(batch: QueueBatchLike, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<void>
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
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
const decoder = new TextDecoder()

function readBytes(exports: BloodWasmExports, ptr: number, len: number): Uint8Array {
  const p = ptr >>> 0
  const n = len >>> 0
  return new Uint8Array(exports.memory.buffer, p, n)
}

function readStr(exports: BloodWasmExports, ptr: number, len: number): string {
  return decoder.decode(readBytes(exports, ptr, len))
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

function requireExports(getExports: () => BloodWasmExports | null): BloodWasmExports {
  const exports = getExports()
  if (!exports) throw new Error('wasm exports accessed before instantiation')
  return exports
}

function createImports(
  env: WorkerEnv,
  ctx: ExecutionContextLike | undefined,
  getExports: () => BloodWasmExports | null,
  onResponse: (bytes: Uint8Array) => void,
  onQueueResult: (bytes: Uint8Array) => void,
): WebAssembly.JspiImports {
  const defer = (promise: Promise<unknown>): void => {
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise)
    }
  }

  return {
    env: {
      wb_write_response(ptr: number, len: number) {
        const exports = requireExports(getExports)
        onResponse(readBytes(exports, ptr, len).slice())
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
        return writeOut(exports, outPtr, outLen, encoder.encode(val))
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
          const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
          const db = getD1Database(env, nsName)
          if (!db) return -2
          const out = await runD1(db, reqBytes)
          return writeOut(requireExports(getExports), outPtr, outLen, out)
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

      wb_fetch: suspending(
        async (reqPtr: number, reqLen: number, outPtr: number, outLen: number) => {
          const exports = requireExports(getExports)
          const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
          try {
            const req = decodeRequest(reqBytes)
            const resp = await globalThis.fetch(req)
            const out = await encodeResponse(resp)
            return writeOut(requireExports(getExports), outPtr, outLen, out)
          } catch {
            return -1
          }
        },
      ),

      wb_ctx_wait_until_fetch(reqPtr: number, reqLen: number) {
        const exports = requireExports(getExports)
        const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
        const req = decodeRequest(reqBytes)
        defer(globalThis.fetch(req).then(() => undefined))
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
        if (!ns) return
        const ttl = Number(ttlSec)
        const opts = ttl > 0 ? { expirationTtl: ttl } : undefined
        defer(ns.put(key, value, opts))
      },

      wb_ctx_wait_until_kv_delete(nsPtr: number, nsLen: number, keyPtr: number, keyLen: number) {
        const exports = requireExports(getExports)
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const ns = getKvNamespace(env, nsName)
        if (!ns) return
        defer(ns.delete(key))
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
          const body = readBytes(exports, bodyPtr, bodyLen).slice()
          const q = getQueueProducer(env, nsName)
          if (!q) return -2
          try {
            const delay = Number(delaySec)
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
          const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
          const bucket = getR2Bucket(env, nsName)
          if (!bucket) return -2
          const out = await runR2(bucket, reqBytes)
          return writeOut(requireExports(getExports), outPtr, outLen, out)
        },
      ),
    },
  }
}

async function runWithBytes(
  wasmModule: WebAssembly.Module,
  env: WorkerEnv,
  ctx: ExecutionContextLike | undefined,
  exportName: string,
  inputBytes: Uint8Array,
): Promise<{ capturedResponse: Uint8Array | null; capturedQueueResult: Uint8Array | null }> {
  let instanceExports: BloodWasmExports | null = null
  let capturedResponse: Uint8Array | null = null
  let capturedQueueResult: Uint8Array | null = null
  const imports = createImports(
    env,
    ctx,
    () => instanceExports,
    (bytes) => {
      capturedResponse = bytes
    },
    (bytes) => {
      capturedQueueResult = bytes
    },
  )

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
  try {
    await entry(ptr, inputBytes.byteLength)
  } catch (err) {
    throw formatTrap(instanceExports, err)
  } finally {
    try {
      instanceExports.blood_free(ptr, allocSize)
    } catch {
      // Instance is discarded after trapping; ignore free errors on teardown.
    }
  }

  return { capturedResponse, capturedQueueResult }
}

export function createWorker(wasmModule: WebAssembly.Module): WorkerHandler {
  if (typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') {
    throw new Error(
      'JSPI (WebAssembly.Suspending / WebAssembly.promising) is required. Use Cloudflare Workers (workerd) or Node.js 24+.',
    )
  }

  return {
    async fetch(request, env, ctx) {
      let reqBytes: Uint8Array
      try {
        reqBytes = await encodeRequest(request)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return new Response(`failed to encode request: ${msg}`, { status: 400 })
      }
      try {
        const { capturedResponse } = await runWithBytes(
          wasmModule,
          env,
          ctx,
          'wb_handle_fetch',
          reqBytes,
        )
        if (!capturedResponse) {
          return new Response('worker returned no response', { status: 500 })
        }
        return decodeResponse(capturedResponse)
      } catch (err) {
        console.error(err)
        return new Response(err instanceof Error ? err.message : String(err), { status: 500 })
      }
    },

    async queue(batch, env, ctx) {
      const batchBytes = encodeQueueBatch(batch)
      const { capturedQueueResult } = await runWithBytes(
        wasmModule,
        env,
        ctx,
        'wb_handle_queue',
        batchBytes,
      )
      if (!capturedQueueResult) {
        throw new Error('worker returned no queue dispositions')
      }
      const dispositions = decodeQueueResults(capturedQueueResult)
      applyQueueDispositions(batch, dispositions)
    },
  }
}
