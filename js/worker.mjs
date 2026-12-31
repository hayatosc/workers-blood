// Cloudflare Workers JSPI bridge for Blood `wasm32-unknown-unknown` modules.
//
// Each `fetch` / `queue` call instantiates a fresh Wasm instance so traps and JSPI suspension
// frames never leak across invocations. Uses standardized JSPI (`WebAssembly.Suspending`
// and `WebAssembly.promising`), supported by Cloudflare `workerd` and Node 24+.

import { encodeRequest, decodeResponse, decodeRequest, encodeResponse } from './abi.mjs'
import { classifyD1Error, runD1 } from './d1.mjs'
import { applyQueueDispositions, decodeQueueResults, encodeQueueBatch } from './queue.mjs'
import { runR2 } from './r2.mjs'
import { formatTrap } from './trap.mjs'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function readBytes(exports, ptr, len) {
  const p = ptr >>> 0
  const n = len >>> 0
  return new Uint8Array(exports.memory.buffer, p, n)
}

function readStr(exports, ptr, len) {
  return decoder.decode(readBytes(exports, ptr, len))
}

function writeOut(exports, outPtr, outLen, data) {
  const cap = outLen >>> 0
  if (data.byteLength > cap) {
    // Signal required buffer length using the negative encoding expected by `pkg/workers/src/host/host.blood`.
    return -(data.byteLength + 3)
  }
  new Uint8Array(exports.memory.buffer, outPtr >>> 0, data.byteLength).set(data)
  return data.byteLength
}

function createImports(env, ctx, getExports, onResponse, onQueueResult) {
  const suspending = (fn) => new WebAssembly.Suspending(fn)
  const defer = (promise) => {
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise)
    }
  }

  return {
    env: {
      wb_write_response(ptr, len) {
        const exports = getExports()
        onResponse(readBytes(exports, ptr, len).slice())
      },

      wb_write_queue_result(ptr, len) {
        const exports = getExports()
        onQueueResult(readBytes(exports, ptr, len).slice())
      },

      wb_env_get(keyPtr, keyLen, outPtr, outLen) {
        const exports = getExports()
        const key = readStr(exports, keyPtr, keyLen)
        const val = env ? env[key] : undefined
        if (typeof val !== 'string') return -1
        return writeOut(exports, outPtr, outLen, encoder.encode(val))
      },

      wb_kv_get: suspending(async (nsPtr, nsLen, keyPtr, keyLen, outPtr, outLen) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const ns = env ? env[nsName] : undefined
        if (!ns || typeof ns.get !== 'function') return -2
        const val = await ns.get(key, { type: 'arrayBuffer' })
        if (val === null || val === undefined) return -1
        const bytes = val instanceof Uint8Array ? val : new Uint8Array(val)
        return writeOut(getExports(), outPtr, outLen, bytes)
      }),

      wb_kv_put: suspending(async (nsPtr, nsLen, keyPtr, keyLen, valPtr, valLen, ttlSec) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const value = readBytes(exports, valPtr, valLen).slice()
        const ns = env ? env[nsName] : undefined
        if (!ns || typeof ns.put !== 'function') return -2
        const ttl = Number(ttlSec)
        const opts = ttl > 0 ? { expirationTtl: ttl } : undefined
        await ns.put(key, value, opts)
        return 0
      }),

      wb_kv_delete: suspending(async (nsPtr, nsLen, keyPtr, keyLen) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const ns = env ? env[nsName] : undefined
        if (!ns || typeof ns.delete !== 'function') return -2
        await ns.delete(key)
        return 0
      }),

      wb_kv_list: suspending(async (nsPtr, nsLen, prefixPtr, prefixLen, outPtr, outLen) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const prefix = readStr(exports, prefixPtr, prefixLen)
        const ns = env ? env[nsName] : undefined
        if (!ns || typeof ns.list !== 'function') return -2
        const res = await ns.list(prefix ? { prefix } : undefined)
        const names = (res?.keys ?? []).map((k) => k.name).join('\n')
        return writeOut(getExports(), outPtr, outLen, encoder.encode(names))
      }),

      wb_d1_run: suspending(async (nsPtr, nsLen, reqPtr, reqLen, outPtr, outLen) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
        const db = env ? env[nsName] : undefined
        if (!db || typeof db.prepare !== 'function') return -2
        const out = await runD1(db, reqBytes)
        return writeOut(getExports(), outPtr, outLen, out)
      }),

      wb_d1_exec_script: suspending(async (nsPtr, nsLen, scriptPtr, scriptLen) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const script = readStr(exports, scriptPtr, scriptLen)
        const db = env ? env[nsName] : undefined
        if (!db || typeof db.exec !== 'function') return -2
        try {
          await db.exec(script)
          return 0
        } catch (err) {
          return -10 - classifyD1Error(err)
        }
      }),

      wb_fetch: suspending(async (reqPtr, reqLen, outPtr, outLen) => {
        const exports = getExports()
        const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
        try {
          const req = decodeRequest(reqBytes)
          const resp = await globalThis.fetch(req)
          const out = await encodeResponse(resp)
          return writeOut(getExports(), outPtr, outLen, out)
        } catch {
          return -1
        }
      }),

      wb_ctx_wait_until_fetch(reqPtr, reqLen) {
        const exports = getExports()
        const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
        const req = decodeRequest(reqBytes)
        defer(globalThis.fetch(req).then(() => {}))
      },

      wb_ctx_wait_until_kv_put(nsPtr, nsLen, keyPtr, keyLen, valPtr, valLen, ttlSec) {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const value = readBytes(exports, valPtr, valLen).slice()
        const ns = env ? env[nsName] : undefined
        if (!ns || typeof ns.put !== 'function') return
        const ttl = Number(ttlSec)
        const opts = ttl > 0 ? { expirationTtl: ttl } : undefined
        defer(ns.put(key, value, opts))
      },

      wb_ctx_wait_until_kv_delete(nsPtr, nsLen, keyPtr, keyLen) {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const key = readStr(exports, keyPtr, keyLen)
        const ns = env ? env[nsName] : undefined
        if (!ns || typeof ns.delete !== 'function') return
        defer(ns.delete(key))
      },

      wb_queue_send: suspending(async (nsPtr, nsLen, bodyPtr, bodyLen, delaySec) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const body = readBytes(exports, bodyPtr, bodyLen).slice()
        const q = env ? env[nsName] : undefined
        if (!q || typeof q.send !== 'function') return -2
        try {
          const delay = Number(delaySec)
          await q.send(body, delay > 0 ? { contentType: 'bytes', delaySeconds: delay } : { contentType: 'bytes' })
          return 0
        } catch {
          return -1
        }
      }),

      wb_r2_call: suspending(async (nsPtr, nsLen, reqPtr, reqLen, outPtr, outLen) => {
        const exports = getExports()
        const nsName = readStr(exports, nsPtr, nsLen)
        const reqBytes = readBytes(exports, reqPtr, reqLen).slice()
        const bucket = env ? env[nsName] : undefined
        if (!bucket || typeof bucket.get !== 'function') return -2
        const out = await runR2(bucket, reqBytes)
        return writeOut(getExports(), outPtr, outLen, out)
      }),
    },
  }
}

async function runWithBytes(wasmModule, env, ctx, exportName, inputBytes) {
  let instanceExports = null
  let capturedResponse = null
  let capturedQueueResult = null
  const imports = createImports(
    env,
    ctx,
    () => instanceExports,
    (bytes) => {
      capturedResponse = bytes
    },
    (bytes) => {
      capturedQueueResult = bytes
    }
  )

  const instance = await WebAssembly.instantiate(wasmModule, imports)
  instanceExports = instance.exports

  if (typeof instanceExports.__wasm_call_ctors === 'function') {
    instanceExports.__wasm_call_ctors()
  }

  const fn = instanceExports[exportName]
  if (typeof fn !== 'function') {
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
    const trapErr = formatTrap(instanceExports, err)
    throw trapErr
  } finally {
    try {
      instanceExports.blood_free(ptr, allocSize)
    } catch {
      // Instance is discarded after trapping; ignore free errors on teardown.
    }
  }

  return { capturedResponse, capturedQueueResult }
}

export function createWorker(wasmModule) {
  if (typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') {
    throw new Error(
      'JSPI (WebAssembly.Suspending / WebAssembly.promising) is required. Use Cloudflare Workers (workerd) or Node.js 24+.'
    )
  }

  return {
    async fetch(request, env, ctx) {
      let reqBytes
      try {
        reqBytes = await encodeRequest(request)
      } catch (err) {
        return new Response(`failed to encode request: ${err}`, { status: 400 })
      }
      try {
        const { capturedResponse } = await runWithBytes(wasmModule, env, ctx, 'wb_handle_fetch', reqBytes)
        if (!capturedResponse) {
          return new Response('worker returned no response', { status: 500 })
        }
        return decodeResponse(capturedResponse)
      } catch (err) {
        console.error(err)
        return new Response(err?.message ?? String(err), { status: 500 })
      }
    },

    async queue(batch, env, ctx) {
      const batchBytes = encodeQueueBatch(batch)
      const { capturedQueueResult } = await runWithBytes(wasmModule, env, ctx, 'wb_handle_queue', batchBytes)
      if (!capturedQueueResult) {
        throw new Error('worker returned no queue dispositions')
      }
      const dispositions = decodeQueueResults(capturedQueueResult)
      applyQueueDispositions(batch, dispositions)
    },
  }
}
