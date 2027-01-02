declare module '*.wasm' {
  const mod: WebAssembly.Module
  export default mod
}

declare module '*/worker.mjs' {
  const worker: {
    scheduled(event: object, env: object, ctx: object): Promise<void>
    email(message: object, env: object): Promise<void>
  }
  export default worker
}

interface WebSocket {
  accept(): void
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}

declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string)
  readonly request: string
  readonly response: string
}

interface Response {
  readonly webSocket?: WebSocket | null
}

interface RequestInit {
  encodeResponseBody?: 'automatic' | 'manual'
}

interface ResponseInit {
  encodeBody?: 'automatic' | 'manual'
}

declare namespace WebAssembly {
  // Standardized JSPI APIs supported in Cloudflare workerd and Node 24+.
  interface Suspending {
    readonly __brand?: 'WebAssembly.Suspending'
  }
  const Suspending: new (fn: (...args: never[]) => Promise<unknown>) => Suspending
  function promising<Args extends readonly unknown[], R>(
    fn: (...args: Args) => R,
  ): (...args: Args) => Promise<Awaited<R>>
  type JspiImportValue = ImportValue | Suspending
  type JspiImports = Record<string, Record<string, JspiImportValue>>
  function instantiate(moduleObject: Module, importObject?: JspiImports): Promise<Instance>
}

declare module 'cloudflare:workers' {
  import type { Socket } from 'cloudflare:sockets'
  export abstract class WorkerEntrypoint<Env = TestEnv> {
    constructor(ctx: { readonly props: unknown }, env: Env)
    protected ctx: { readonly props: unknown }
    protected env: Env
  }
  export interface WorkflowStep {
    do<T>(
      name: string,
      config: {
        retries?: {
          limit: number
          delay: number | string
          backoff?: 'constant' | 'linear' | 'exponential'
        }
        timeout?: number | string
        sensitive?: 'output'
      },
      callback: (ctx: { step: { name: string; count: number }; attempt: number }) => Promise<T>,
    ): Promise<T>
    do<T>(
      name: string,
      callback: (ctx: { step: { name: string; count: number }; attempt: number }) => Promise<T>,
    ): Promise<T>
  }
  export abstract class WorkflowEntrypoint<Env = TestEnv> {
    constructor(ctx: { readonly props: unknown }, env: Env)
    protected ctx: { readonly props: unknown }
    protected env: Env
    abstract run(event: { payload: unknown }, step: WorkflowStep): Promise<unknown>
  }
  export interface DurableObjectStub {
    fetch(input: Request | string, init?: RequestInit): Promise<Response>
  }
  export interface DurableObjectState {
    acceptWebSocket(socket: WebSocket, tags?: string[]): void
    getWebSockets(tag?: string): WebSocket[]
    setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void
    getWebSocketAutoResponse(): WebSocketRequestResponsePair | null
    getWebSocketAutoResponseTimestamp(socket: WebSocket): Date | null
    setHibernatableWebSocketEventTimeout(timeoutMs?: number): void
    getHibernatableWebSocketEventTimeout(): number | null
    getTags(socket: WebSocket): string[]
    readonly storage: {
      readonly sql: {
        readonly databaseSize: number
        exec(
          query: string,
          ...bindings: unknown[]
        ): {
          columnNames: string[]
          readonly rowsRead: number
          readonly rowsWritten: number
          raw(): IterableIterator<(string | number | ArrayBuffer | null)[]>
          close(): void
        }
      }
      getAlarm(): Promise<number | null>
      setAlarm(time: number | Date): Promise<void>
      deleteAlarm(): Promise<void>
      readonly kv: {
        list(options?: {
          prefix?: string
          start?: string
          startAfter?: string
          end?: string
          reverse?: boolean
          limit?: number
        }): Iterable<[string, unknown]>
        get(key: string): unknown
        put(key: string, value: unknown): void
        delete(key: string): boolean
      }
      transactionSync<T>(callback: () => T): T
    }
    readonly id: { toString(): string }
    waitUntil(promise: Promise<unknown>): void
  }
  export class DurableObject<Env = TestEnv> {
    constructor(ctx: DurableObjectState, env: Env)
    protected ctx: DurableObjectState
    protected env: Env
  }
  export interface KvNamespaceTest {
    delete(key: string): Promise<void>
    list(options: { prefix: string }): Promise<{ keys: Array<{ name: string }> }>
    get(key: string, options?: { type: 'text'; cacheTtl?: number }): Promise<string | null>
    get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>
    getWithMetadata(
      key: string,
      type: 'arrayBuffer',
    ): Promise<{ value: ArrayBuffer | null; metadata: unknown }>
    put(
      key: string,
      value: string | ArrayBuffer | ArrayBufferView,
      options?: { metadata?: unknown },
    ): Promise<void>
  }
  export interface D1StatementTest {
    bind(...values: unknown[]): D1StatementTest
    first<T = Record<string, unknown>>(): Promise<T | null>
    run(): Promise<unknown>
    all(): Promise<{ results: Record<string, unknown>[] }>
  }
  export interface D1Test {
    prepare(query: string): D1StatementTest
  }
  export interface QueueTest {
    send(body: unknown, opts?: { contentType?: string; delaySeconds?: number }): Promise<void>
  }
  export interface R2TestObject {
    readonly httpMetadata?: { contentType?: string; cacheControl?: string }
    readonly customMetadata?: Record<string, string>
    arrayBuffer(): Promise<ArrayBuffer>
    text(): Promise<string>
  }
  export interface R2Test {
    get(key: string): Promise<R2TestObject | null>
    put(
      key: string,
      value: string,
      options?: Pick<R2TestObject, 'httpMetadata' | 'customMetadata'>,
    ): Promise<{ readonly version: string; readonly httpEtag: string; readonly uploaded: Date }>
    head(key: string): Promise<{ readonly version: string } | null>
  }
  export interface TestEnv {
    TEST_GREETINGS: { create(options: { id: string }): Promise<{ id: string }> }
    TEST_CHECKOUT: {
      create(options: { id: string; params?: unknown }): Promise<{ id: string }>
    }
    KV: KvNamespaceTest
    INBOX: KvNamespaceTest
    DAYS: KvNamespaceTest
    ORDERS: TestEnv['TEST_CHECKOUT']
    DB: D1Test
    JOBS: QueueTest
    NAMES: QueueTest
    BUCKET: R2Test
    ARCHIVE: R2Test
    IMAGES: {
      hosted: {
        upload(
          input: ArrayBuffer,
          options: {
            id: string
            filename: string
            creator: string
            metadata: Record<string, unknown>
          },
        ): Promise<{ id: string }>
      }
    }
    STREAM: {
      upload(
        body: ReadableStream<Uint8Array>,
        options: {
          meta: Record<string, string>
          creator?: string
          allowedOrigins?: string[]
          thumbnailTimestampPct?: number
        },
      ): Promise<{ id: string; created: string }>
      video(id: string): {
        captions: { upload(language: string, data: ReadableStream<Uint8Array>): Promise<unknown> }
        downloads: { generate(type: 'default' | 'audio'): Promise<unknown> }
      }
    }
    [key: string]: unknown
  }
  export const env: TestEnv
  export const exports: {
    Greeter(options: { props: { prefix?: string } }): { greet(name: string): Promise<string> }
    GreetingWorkflow: unknown
    Counter: { getByName(name: string): DurableObjectStub & { add(by: unknown): Promise<number> } }
    Ledger: {
      getByName(name: string): {
        move_cents(from: string, into: string, cents: number): Promise<void>
        balances(): Promise<number[]>
        rename(from: string, into: string, failAfter: boolean): Promise<void>
        called(): Promise<string>
        fill(count: number): Promise<number[]>
        trap_inside_transaction(): Promise<void>
        clear(): Promise<void>
        broken_promises(): Promise<string[]>
      }
    }
    TodoObject: { getByName(name: string): DurableObjectStub }
    JobObject: {
      idFromName(name: string): { toString(): string }
      get(
        id: { toString(): string },
        options?: { retry?: { maxRetries?: number; timeoutMs?: number } },
      ): DurableObjectStub
      getByName(name: string): DurableObjectStub
    }
    Room: { getByName(name: string): DurableObjectStub }
    Echo: { idFromName(name: string): { toString(): string } }
    default: {
      connect(address: string, options?: { allowHalfOpen: boolean }): Socket
      fetch(input: string | Request, init?: RequestInit): Promise<Response>
    }
  }
}

declare module 'cloudflare:test' {
  import type { DurableObjectState, DurableObjectStub, TestEnv } from 'cloudflare:workers'
  export function reset(): Promise<void>
  export interface WorkflowInstanceModifier {
    disableRetryDelays(): Promise<void>
    mockStepError(step: { name: string }, error: Error, times: number): Promise<void>
    mockStepResult(step: { name: string }, result: unknown): Promise<void>
  }
  export interface WorkflowInstanceIntrospector extends AsyncDisposable {
    modify(
      fn: (modifier: WorkflowInstanceModifier) => Promise<void>,
    ): Promise<WorkflowInstanceIntrospector>
    waitForStatus(status: 'complete' | 'errored'): Promise<void>
    waitForStepResult(step: { name: string }): Promise<unknown>
    getOutput(): Promise<unknown>
  }
  export function introspectWorkflowInstance(
    workflow: TestEnv['TEST_GREETINGS'],
    id: string,
  ): Promise<WorkflowInstanceIntrospector>
  export function runInDurableObject<T>(
    stub: DurableObjectStub,
    callback: (instance: unknown, state: DurableObjectState) => T,
  ): Promise<Awaited<T>>
  export function evictDurableObject(stub: DurableObjectStub): Promise<void>
  export function runDurableObjectAlarm(stub: DurableObjectStub): Promise<boolean>
  export interface TestExecutionContext {
    waitUntil(promise: Promise<unknown>): void
    passThroughOnException(): void
  }
  export interface TestMessage {
    readonly id: string
    readonly timestamp: Date
    readonly attempts: number
    readonly body: unknown
    ack(): void
    retry(opts?: { delaySeconds?: number }): void
  }
  export interface TestMessageBatch {
    readonly queue: string
    readonly messages: TestMessage[]
    ackAll(): void
    retryAll(opts?: { delaySeconds?: number }): void
  }
  export interface TestQueueResult {
    outcome: string
    ackAll: boolean
    retryBatch: { retry: boolean }
    explicitAcks: string[]
    retryMessages: Array<{ msgId: string }>
  }
  export function createScheduledController(options: { cron: string; scheduledTime: number }): {
    cron: string
    scheduledTime: number
    noRetry(): void
  }
  export function createExecutionContext(): TestExecutionContext
  export function waitOnExecutionContext(ctx: TestExecutionContext): Promise<void>
  export function createMessageBatch(
    queueName: string,
    messages: Array<{ id: string; timestamp: Date; attempts: number; body: unknown }>,
  ): TestMessageBatch
  export function getQueueResult(
    batch: TestMessageBatch,
    ctx: TestExecutionContext,
  ): Promise<TestQueueResult>
}
