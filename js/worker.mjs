// Cloudflare Workers JSPI bridge for Blood `wasm32-unknown-unknown` modules.
//
// Each `fetch` call instantiates a fresh Wasm instance so traps and JSPI suspension
// frames never leak across requests. Uses standardized JSPI (`WebAssembly.Suspending`
// and `WebAssembly.promising`), supported by Cloudflare `workerd` and Node 24+.

import { encodeRequest, decodeResponse } from './abi.mjs'
import { classifyD1Error, runD1 } from './d1.mjs'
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
    // Signal required buffer length using the negative encoding expected by `src/host.blood`.
    return -(data.byteLength + 3)
  }
  new Uint8Array(exports.memory.buffer, outPtr >>> 0, data.byteLength).set(data)
  return data.byteLength
}

function createImports(env, getExports, onResponse) {
  const suspending = (fn) => new WebAssembly.Suspending(fn)

  return {
    env: {
      wb_write_response(ptr, len) {
        const exports = getExports()
        onResponse(readBytes(exports, ptr, len).slice())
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
    },
  }
}

export function createWorker(wasmModule) {
  if (typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') {
    throw new Error(
      'JSPI (WebAssembly.Suspending / WebAssembly.promising) is required. Use Cloudflare Workers (workerd) or Node.js 24+.'
    )
  }

  return {
    async fetch(request, env, _ctx) {
      let instanceExports = null
      let capturedResponse = null
      const imports = createImports(
        env,
        () => instanceExports,
        (bytes) => {
          capturedResponse = bytes
        }
      )

      let instance
      try {
        instance = await WebAssembly.instantiate(wasmModule, imports)
      } catch (err) {
        return new Response(`failed to instantiate wasm module: ${err}`, { status: 500 })
      }
      instanceExports = instance.exports

      if (typeof instanceExports.__wasm_call_ctors === 'function') {
        instanceExports.__wasm_call_ctors()
      }

      const reqBytes = await encodeRequest(request)
      const allocSize = Math.max(1, reqBytes.byteLength)
      const reqPtr = instanceExports.blood_alloc(allocSize, 16) >>> 0
      if (reqPtr === 0) {
        return new Response('wasm allocation failed', { status: 500 })
      }
      new Uint8Array(instanceExports.memory.buffer, reqPtr, reqBytes.byteLength).set(reqBytes)

      const handleFetch = WebAssembly.promising(instanceExports.wb_handle_fetch)
      try {
        await handleFetch(reqPtr, reqBytes.byteLength)
      } catch (err) {
        const trapErr = formatTrap(instanceExports, err)
        console.error(trapErr)
        return new Response(trapErr.message, { status: 500 })
      } finally {
        try {
          instanceExports.blood_free(reqPtr, allocSize)
        } catch {
          // Instance is discarded after trapping; ignore free errors on teardown.
        }
      }

      if (!capturedResponse) {
        return new Response('worker returned no response', { status: 500 })
      }
      return decodeResponse(capturedResponse)
    },
  }
}
