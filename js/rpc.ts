import type { Socket, connect as cloudflareConnect } from 'cloudflare:sockets'
import { decodeResponse } from './abi.ts'
import {
  binding,
  cancelUnused,
  classBinding,
  decodePlainJson,
  encodePlainJson,
  isBodyStream,
  isDisposable,
  isFetcher,
  isObject,
  isRecord,
  json,
  type Invocation,
  type JsonValue,
  type Streams,
} from './invocation.ts'

export type { JsonValue } from './invocation.ts'

export function decodeRpcJson(bytes: Uint8Array): JsonValue {
  return decodePlainJson(bytes, 'RPC')
}

export function encodeRpcJson(value: unknown): Uint8Array {
  return encodePlainJson(value, 'RPC')
}

export interface RpcReply {
  id: number
  head?: Uint8Array
}

export function decodeRpcReply({ id, head }: RpcReply, streams: Streams) {
  if (!head) return streams.take(id)
  const body = id ? streams.take(id) : undefined
  try {
    return decodeResponse(head, body)
  } catch (error) {
    void cancelUnused(body)
    throw error
  }
}

const reserved = new Set([
  'prototype',
  'then',
  'dup',
  'id',
  'name',
  'fetch',
  'connect',
  'alarm',
  'webSocketMessage',
  'webSocketClose',
  'webSocketError',
])

type Stub = Record<string, unknown> & {
  fetch(request: Request): Promise<Response>
  connect?: typeof cloudflareConnect
}

type RpcOperation = `${'service' | 'durable'}.rpc${'' | 'Stream' | 'Response'}`
type RpcOutput = { kind: 'stream' | 'response'; streams: Streams }

function rpcOutput(op: RpcOperation, streams: Streams): RpcOutput | undefined {
  if (op === 'service.rpcStream' || op === 'durable.rpcStream') return { kind: 'stream', streams }
  if (op === 'service.rpcResponse' || op === 'durable.rpcResponse')
    return { kind: 'response', streams }
  return undefined
}

export class RpcStub {
  readonly #stub: Stub
  readonly kind: 'Durable Object' | 'Service'

  constructor(stub: unknown, kind: 'Durable Object' | 'Service') {
    if (!isFetcher(stub)) throw new TypeError(`Invalid ${kind} stub`)
    this.#stub = stub
    this.kind = kind
  }

  fetch(request: Request): Promise<Response> {
    return this.#stub.fetch(request)
  }

  connect(...args: Parameters<typeof cloudflareConnect>): Socket {
    if (this.kind !== 'Service' || typeof this.#stub.connect !== 'function')
      throw new TypeError('Service does not support TCP connections')
    return this.#stub.connect(...args)
  }

  async call(args: Record<string, unknown>, body: Uint8Array, streams: Streams, op: RpcOperation) {
    const { method, stream } = args
    if (stream !== undefined && typeof stream !== 'number')
      throw new TypeError('Invalid RPC stream')
    const input = stream === undefined ? undefined : streams.take(stream)
    try {
      return await this.rpc(method, body, rpcOutput(op, streams), input)
    } catch (error) {
      void cancelUnused(input)
      throw error
    }
  }

  private resolveMethod(method: unknown) {
    const proto: unknown = Object.getPrototypeOf(this.#stub)
    if (
      typeof method !== 'string' ||
      !/^[a-zA-Z_$][\w$]*$/.test(method) ||
      method in Function.prototype ||
      reserved.has(method) ||
      (isObject(proto) && method in proto)
    )
      throw new TypeError(`Invalid ${this.kind} method`)
    const fn = this.#stub[method]
    if (typeof fn !== 'function') throw new TypeError(`Missing ${this.kind} method`)
    return (args: unknown[]): unknown => Reflect.apply(fn, this.#stub, args)
  }

  requestClient(method: unknown) {
    const invoke = this.resolveMethod(method)
    return {
      async fetch(request: Request) {
        const result = await invoke([request])
        if (result instanceof Response) return result
        if (isBodyStream(result)) void cancelUnused(result)
        if (isDisposable(result)) result[Symbol.dispose]()
        throw new TypeError('Expected RPC response')
      },
    }
  }

  async rpc(
    method: unknown,
    body: Uint8Array,
    output?: RpcOutput,
    input?: ReadableStream<Uint8Array>,
  ): Promise<Uint8Array> {
    const args = decodeRpcJson(body)
    if (!Array.isArray(args)) throw new TypeError('Invalid RPC arguments')
    const result = await this.resolveMethod(method)(input ? [...args, input] : args)
    try {
      if (result instanceof Response) {
        if (output?.kind === 'response') return await output.streams.encodeResponse(result)
        void cancelUnused(result.body)
        throw new TypeError('Unexpected RPC response')
      }
      if (isBodyStream(result)) {
        if (output?.kind === 'stream') return json(output.streams.add(result))
        void cancelUnused(result)
        throw new TypeError('Unexpected RPC stream')
      }
      if (output) throw new TypeError(`Expected RPC ${output.kind}`)
      return encodeRpcJson(result ?? null)
    } finally {
      if (isDisposable(result)) result[Symbol.dispose]()
    }
  }
}

export function openService(
  invocation: Invocation,
  name: unknown,
  loopback?: { exports: unknown; props: Uint8Array },
): Uint8Array {
  const source = loopback ? loopback.exports : invocation.env
  if (!isRecord(source)) throw new TypeError('Missing service exports')
  let service = binding(source, name)
  if (loopback && loopback.props.length) {
    if (typeof service !== 'function') throw new TypeError('Invalid service factory')
    const props = decodeRpcJson(loopback.props)
    service = Reflect.apply(service, source, [{ props }])
  }
  return json(invocation.save(new RpcStub(service, 'Service')))
}

/** One call to an entrypoint that Blood keeps no handle to. */
export function callService(ctx: Invocation, args: Record<string, unknown>, body: Uint8Array) {
  return new RpcStub(classBinding(ctx, args.binding), 'Service').rpc(args.method, body)
}
