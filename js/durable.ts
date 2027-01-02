import { isU32, optionalU32, positiveU32, WireWriter } from './abi.ts'
import { RpcStub } from './rpc.ts'
import { Transactions } from './transaction.ts'
import {
  isStringArray,
  classBinding,
  isBindingTarget,
  isRecord,
  json,
  MissingBinding,
  type Invocation,
} from './invocation.ts'

interface DurableStubOptions {
  locationHint?: string
  retry?: { maxRetries?: number; timeoutMs?: number }
}

interface Namespace {
  idFromName(name: string): unknown
  idFromString(text: string): unknown
  newUniqueId(): unknown
  jurisdiction(scope: string): unknown
  get(id: unknown, options?: DurableStubOptions): unknown
}

function isNamespace(value: unknown): value is Namespace {
  return (
    isBindingTarget(value) &&
    'idFromName' in value &&
    typeof value.idFromName === 'function' &&
    'get' in value &&
    typeof value.get === 'function'
  )
}

function scopedNamespace(ctx: Invocation, args: Record<string, unknown>): Namespace {
  const ns = classBinding(ctx, args.binding)
  if (!isNamespace(ns)) throw new TypeError('Invalid Durable Object namespace')
  const scope = args.jurisdiction
  if (scope === undefined || scope === null) return ns
  if (scope !== 'eu' && scope !== 'us' && scope !== 'fedramp')
    throw new TypeError('Invalid Durable Object jurisdiction')
  const scoped = ns.jurisdiction(scope)
  if (!isNamespace(scoped)) throw new TypeError('Invalid Durable Object namespace')
  return scoped
}

function checkStubOptions(options: unknown): asserts options is DurableStubOptions | undefined {
  if (options === undefined) return
  if (!isRecord(options)) throw new TypeError('Invalid Durable Object options')
  const { locationHint, retry } = options
  if (locationHint !== undefined && typeof locationHint !== 'string')
    throw new TypeError('Invalid location hint')
  if (retry === undefined) return
  if (!isRecord(retry) || !optionalU32(retry.maxRetries) || !optionalU32(retry.timeoutMs))
    throw new TypeError('Invalid Durable Object retry')
}

class DurableId {
  readonly #ns: Namespace
  readonly #id: unknown

  constructor(ns: Namespace, id: unknown) {
    this.#ns = ns
    this.#id = id
  }

  get(options: unknown): DurableStub {
    checkStubOptions(options)
    return new DurableStub(options ? this.#ns.get(this.#id, options) : this.#ns.get(this.#id))
  }
}

class DurableStub extends RpcStub {
  constructor(stub: unknown) {
    super(stub, 'Durable Object')
  }
}

function isNativeId(value: unknown): value is { toString(): string } {
  return isRecord(value) && typeof value.toString === 'function'
}

function validId(text: unknown): text is string {
  return typeof text === 'string' && /^[0-9a-fA-F]{64}$/.test(text)
}

function idText(id: unknown): string {
  if (!isNativeId(id)) throw new TypeError('Invalid Durable Object ID')
  const text = id.toString()
  if (!validId(text)) throw new TypeError('Invalid Durable Object ID')
  return text
}

export interface DurableSqlLike {
  readonly databaseSize?: number
  exec(
    query: string,
    ...bindings: unknown[]
  ): {
    readonly columnNames: string[]
    readonly rowsRead?: number
    readonly rowsWritten: number
    raw(): Iterable<unknown[]>
    close(): void
  }
}

export const DURABLE_LIST_MAX_LIMIT = 2 ** 31 - 1

interface DurableListOptions {
  prefix: string
  start?: string
  startAfter?: string
  end?: string
  reverse: boolean
  limit: number
}

export interface DurableStorageLike {
  readonly sql?: DurableSqlLike
  sync?(): Promise<void>
  getCurrentBookmark?(): Promise<string>
  getBookmarkForTime?(timestamp: number): Promise<string>
  getAlarm?(): Promise<number | null>
  setAlarm?(time: number): Promise<void>
  deleteAlarm?(): Promise<void>
  readonly kv?: {
    list?(options: DurableListOptions): Iterable<[string, unknown]>
    get(key: string): unknown
    put(key: string, value: Uint8Array): void
    delete(key: string): boolean
  }
  transactionSync?<T>(callback: () => T): T
  transaction?<T>(callback: () => Promise<T>): Promise<T>
  deleteAll?(): Promise<void>
}

export interface DurableAlarmInfoLike {
  readonly isRetry: boolean
  readonly retryCount: number
  readonly scheduledTime?: number
}

export function encodeDurableAlarm(info: DurableAlarmInfoLike | undefined): Uint8Array {
  if (info === undefined) return json(null)
  if (typeof info.isRetry !== 'boolean' || !isU32(info.retryCount))
    throw new TypeError('Invalid Durable Object alarm metadata')
  return json({
    retry_count: info.retryCount,
    is_retry: info.isRetry,
    scheduled_time_ms: info.scheduledTime === undefined ? null : alarmTime(info.scheduledTime),
  })
}

const MAX_ALARM_MS = Number(0x7fff_ffff_ffff_ffffn / 1_000_000n)

function alarmTime(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_ALARM_MS)
    throw new TypeError('Invalid Durable Object alarm time')
  return value
}

async function runAlarmCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  storage: DurableStorageLike | undefined,
): Promise<Uint8Array> {
  if (body.length) throw new TypeError('Unexpected Durable Object alarm payload')
  switch (op) {
    case 'durable.alarm.get': {
      if (!storage?.getAlarm) throw new MissingBinding('No Durable Object alarm storage')
      const time = await storage.getAlarm()
      return json(time === null ? null : alarmTime(time))
    }
    case 'durable.alarm.set':
      if (!storage?.setAlarm) throw new MissingBinding('No Durable Object alarm storage')
      await storage.setAlarm(alarmTime(args.time_ms))
      return json(true)
    case 'durable.alarm.delete':
      if (!storage?.deleteAlarm) throw new MissingBinding('No Durable Object alarm storage')
      await storage.deleteAlarm()
      return json(true)
    default:
      throw new Error('Unknown Durable Object alarm operation')
  }
}

function storedBytes(value: unknown): Uint8Array | undefined {
  if (value === undefined || value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new TypeError('Expected a binary Durable Object value')
}

function valueSize(size: unknown): number {
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
    throw new TypeError('Invalid Durable Object value length')
  return size
}

function listStorage(
  kv: NonNullable<DurableStorageLike['kv']>,
  args: Record<string, unknown>,
  body: Uint8Array,
  includeValues: boolean,
): Uint8Array {
  if (!kv.list) throw new MissingBinding('No Durable Object key listing')
  const { prefix, start, startAfter, end, reverse, limit } = args
  if (
    body.length ||
    typeof prefix !== 'string' ||
    typeof reverse !== 'boolean' ||
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > DURABLE_LIST_MAX_LIMIT ||
    (start !== undefined && typeof start !== 'string') ||
    (startAfter !== undefined && typeof startAfter !== 'string') ||
    (end !== undefined && typeof end !== 'string') ||
    (start !== undefined && startAfter !== undefined)
  )
    throw new TypeError('Invalid Durable Object key range')
  const keys: string[] = []
  const out = includeValues ? new WireWriter() : undefined
  let count = 0
  const entries = kv.list({
    prefix,
    reverse,
    limit,
    ...(start !== undefined && { start }),
    ...(startAfter !== undefined && { startAfter }),
    ...(end !== undefined && { end }),
  })
  for (const entry of entries) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      count >= limit
    )
      throw new TypeError('Invalid Durable Object key page')
    if (out) {
      const value = storedBytes(entry[1])
      if (value === undefined) throw new TypeError('Missing Durable Object entry value')
      out.writeStr(entry[0])
      out.writeBytes(value)
    } else {
      keys.push(entry[0])
    }
    count++
  }
  if (!out) return json(keys)
  out.writeU32(count)
  return out.finish()
}

function getMany(
  kv: NonNullable<DurableStorageLike['kv']>,
  keys: unknown,
  body: Uint8Array,
): Uint8Array {
  if (body.length || !isStringArray(keys)) throw new TypeError('Invalid Durable Object read batch')
  const values = new Map<string, Uint8Array | undefined>()
  const out = new WireWriter()
  for (const key of keys) {
    if (!values.has(key)) values.set(key, storedBytes(kv.get(key)))
    const value = values.get(key)
    out.writeU8(value === undefined ? 0 : 1)
    if (value !== undefined) out.writeBytes(value)
  }
  return out.finish()
}

function sameStoredValue(current: Uint8Array | undefined, expected: Uint8Array | undefined) {
  if (current === undefined || expected === undefined) return current === expected
  if (current.length !== expected.length) return false
  for (let i = 0; i < current.length; i++) {
    if (current[i] !== expected[i]) return false
  }
  return true
}

function storageBatch(
  storage: DurableStorageLike,
  entries: unknown,
  body: Uint8Array,
  mode: 'write' | 'exchange',
) {
  if (!Array.isArray(entries)) throw new TypeError('Invalid Durable Object batch')
  const checks = mode === 'exchange' ? new Map<string, Uint8Array | undefined>() : undefined
  const writes: { key: string; value: Uint8Array | undefined }[] = []
  let offset = 0
  function read(length: unknown) {
    if (length === null) return undefined
    const start = offset
    offset += valueSize(length)
    if (offset > body.length) throw new TypeError('Truncated Durable Object storage payload')
    return body.subarray(start, offset)
  }
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.key !== 'string' || checks?.has(entry.key))
      throw new TypeError('Invalid or duplicate Durable Object key')
    const { key } = entry
    const expected = checks && read(entry.expected_len)
    checks?.set(key, expected)
    const value = read(checks ? entry.replacement_len : entry.value_len)
    if (!checks || expected !== undefined || value !== undefined) writes.push({ key, value })
  }
  if (offset !== body.length) throw new TypeError('Unexpected Durable Object storage payload')
  const { kv } = storage
  if (!kv || !storage.transactionSync)
    throw new MissingBinding('No Durable Object transaction support')
  return json(
    storage.transactionSync(() => {
      if (checks) {
        for (const [key, expected] of checks) {
          if (!sameStoredValue(storedBytes(kv.get(key)), expected)) return false
        }
      }
      let deleted = 0
      for (const { key, value } of writes) {
        if (value !== undefined) kv.put(key, new Uint8Array(value))
        else if (kv.delete(key)) deleted++
      }
      return checks ? true : deleted
    }),
  )
}

function runStorageCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  storage: DurableStorageLike | undefined,
): Uint8Array {
  if (op === 'durable.storage.databaseSize') {
    if (body.length) throw new TypeError('Unexpected database size payload')
    const size = storage?.sql?.databaseSize
    if (size === undefined) throw new MissingBinding('No SQLite database size API')
    if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('Invalid SQLite database size')
    return json(size)
  }
  if (!storage?.kv) throw new MissingBinding('No active SQLite-backed Durable Object')
  if (op === 'durable.storage.listKeys' || op === 'durable.storage.listEntries')
    return listStorage(storage.kv, args, body, op === 'durable.storage.listEntries')
  if (op === 'durable.storage.writeMany') return storageBatch(storage, args.writes, body, 'write')
  if (op === 'durable.storage.exchangeMany')
    return storageBatch(storage, args.changes, body, 'exchange')
  if (op === 'durable.storage.getMany') return getMany(storage.kv, args.keys, body)
  const { key } = args
  if (typeof key !== 'string') throw new TypeError('Invalid Durable Object storage key')
  const { kv } = storage
  switch (op) {
    case 'durable.storage.get': {
      if (body.length) throw new TypeError('Unexpected Durable Object read payload')
      const value = storedBytes(kv.get(key))
      if (value === undefined) return Uint8Array.of(0)
      const out = new Uint8Array(value.length + 1)
      out.set(value)
      out[value.length] = 1
      return out
    }
    case 'durable.storage.put':
      kv.put(key, new Uint8Array(body))
      return json(true)
    case 'durable.storage.delete':
      if (body.length) throw new TypeError('Unexpected Durable Object delete payload')
      return json(kv.delete(key))
    case 'durable.storage.exchange':
      return storageBatch(storage, [args], body, 'exchange')
    default:
      throw new Error('Unknown Durable Object storage operation')
  }
}

export const WEBSOCKET_MAX_EVENT_TIMEOUT_MS = 604_800_000

function eventTimeout(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > WEBSOCKET_MAX_EVENT_TIMEOUT_MS
  )
    throw new TypeError('Invalid WebSocket event timeout')
  return value
}

async function runTransactionCall(op: string, args: Record<string, unknown>, ctx: Invocation) {
  const storage = ctx.durable?.storage
  if (!storage) throw new MissingBinding('No active Durable Object')
  const { id, savepoint } = args
  if (
    (id !== undefined && !positiveU32(id)) ||
    (savepoint !== undefined && !positiveU32(savepoint))
  )
    throw new TypeError('Invalid Durable Object transaction')
  const transactions = (ctx.transactions ??= new Transactions(storage))
  switch (op) {
    case 'durable.transaction.begin':
      return json(await transactions.begin(savepoint))
    case 'durable.transaction.commit':
      await transactions.commit({ id, savepoint })
      return new Uint8Array()
    case 'durable.transaction.rollback':
      await transactions.rollback({ id, savepoint })
      return new Uint8Array()
    default:
      throw new Error('Unknown Durable Object transaction operation')
  }
}

export async function runDurableCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op.startsWith('durable.alarm.')) return runAlarmCall(op, args, body, ctx.durable?.storage)
  if (op === 'durable.storage.sync') {
    if (body.length) throw new TypeError('Unexpected storage sync payload')
    const storage = ctx.durable?.storage
    if (!storage?.sync) throw new MissingBinding('No Durable Object storage sync API')
    await storage.sync()
    return new Uint8Array()
  }
  if (op === 'durable.storage.deleteAll') {
    if (body.length) throw new TypeError('Unexpected Durable Object deleteAll payload')
    const storage = ctx.durable?.storage
    if (!storage?.deleteAll) throw new MissingBinding('No Durable Object storage delete API')
    await storage.deleteAll()
    return new Uint8Array()
  }
  if (op.startsWith('durable.transaction.')) return runTransactionCall(op, args, ctx)
  if (op.startsWith('durable.storage.')) return runStorageCall(op, args, body, ctx.durable?.storage)
  if (op === 'durable.bookmark.current' || op === 'durable.bookmark.forTime') {
    if (body.length) throw new TypeError('Unexpected bookmark payload')
    const storage = ctx.durable?.storage
    let bookmark: string
    if (op === 'durable.bookmark.current') {
      if (!storage?.getCurrentBookmark) throw new MissingBinding('No current bookmark API')
      bookmark = await storage.getCurrentBookmark()
    } else {
      if (!storage?.getBookmarkForTime) throw new MissingBinding('No bookmark lookup API')
      const ms = args.time_ms
      if (typeof ms !== 'number' || !Number.isInteger(ms) || Math.abs(ms) > 8_640_000_000_000_000)
        throw new TypeError('Invalid bookmark time')
      bookmark = await storage.getBookmarkForTime(ms)
    }
    if (typeof bookmark !== 'string' || !bookmark.trim() || !bookmark.isWellFormed())
      throw new TypeError('Invalid Durable Object bookmark')
    return json(bookmark)
  }
  if (op === 'durable.websocketTimeout.get' || op === 'durable.websocketTimeout.set') {
    const state = ctx.durable
    if (body.length) throw new TypeError('Unexpected WebSocket timeout payload')
    if (op === 'durable.websocketTimeout.get') {
      if (!state?.getHibernatableWebSocketEventTimeout)
        throw new MissingBinding('No WebSocket event timeout API')
      const ms = state.getHibernatableWebSocketEventTimeout()
      if (ms === 0) throw new TypeError('Invalid WebSocket event timeout')
      return json(ms === null ? null : eventTimeout(ms))
    }
    if (!state?.setHibernatableWebSocketEventTimeout)
      throw new MissingBinding('No WebSocket event timeout API')
    const ms = eventTimeout(args.timeout_ms)
    if (ms === 0) state.setHibernatableWebSocketEventTimeout()
    else state.setHibernatableWebSocketEventTimeout(ms)
    return new Uint8Array()
  }
  if (op.startsWith('durable.autoResponse.')) {
    const state = ctx.durable
    if (body.length) throw new TypeError('Unexpected WebSocket auto-response payload')
    if (op === 'durable.autoResponse.get') {
      if (!state?.getWebSocketAutoResponse)
        throw new MissingBinding('No WebSocket auto-response API')
      const pair = state.getWebSocketAutoResponse()
      return json(pair === null ? null : { request: pair.request, response: pair.response })
    }
    if (!state?.setWebSocketAutoResponse) throw new MissingBinding('No WebSocket auto-response API')
    if (op === 'durable.autoResponse.clear') state.setWebSocketAutoResponse()
    else if (
      op === 'durable.autoResponse.set' &&
      typeof args.request === 'string' &&
      typeof args.response === 'string'
    )
      state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(args.request, args.response))
    else throw new TypeError('Invalid WebSocket auto-response')
    return new Uint8Array()
  }
  if (op === 'durable.id') {
    if (!ctx.durable) throw new Error('No active Durable Object')
    return json(idText(ctx.durable.id))
  }
  if (op === 'durable.rpc' || op === 'durable.rpcStream' || op === 'durable.rpcResponse') {
    const stub = ctx.value(args.id)
    if (!(stub instanceof DurableStub)) throw new TypeError('Invalid Durable Object stub')
    return stub.call(args, body, ctx.streams, op)
  }
  if (op === 'durable.stub') {
    const ref = ctx.value(args.id)
    if (!(ref instanceof DurableId)) throw new TypeError('Invalid Durable Object ID handle')
    return json(ctx.save(ref.get(args.options)))
  }
  const ns = scopedNamespace(ctx, args)
  let id: unknown
  switch (op) {
    case 'durable.get':
      if (typeof args.name !== 'string') throw new TypeError('Invalid Durable Object name')
      return json(ctx.save(new DurableId(ns, ns.idFromName(args.name)).get(args.options)))
    case 'durable.call': {
      if (typeof args.object !== 'string') throw new TypeError('Invalid Durable Object name')
      const stub = new DurableId(ns, ns.idFromName(args.object)).get(undefined)
      return stub.rpc(args.method, body)
    }
    case 'durable.idFromName':
      if (typeof args.value !== 'string') throw new TypeError('Invalid Durable Object name')
      id = ns.idFromName(args.value)
      break
    case 'durable.idFromString':
      if (!validId(args.value)) throw new TypeError('Invalid Durable Object ID')
      id = ns.idFromString(args.value)
      break
    case 'durable.newUniqueId':
      id = ns.newUniqueId()
      break
    default:
      throw new Error('Unknown Durable Object operation')
  }
  const text = idText(id)
  return json({ ...ctx.save(new DurableId(ns, id)), text })
}
