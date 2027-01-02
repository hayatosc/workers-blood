import { MissingBinding } from './invocation.ts'

type HostCall = (op: string, args: Record<string, unknown>, body: Uint8Array) => Promise<Uint8Array>

/**
 * Host calls Blood started and has not settled yet (`workers.Pending`).
 *
 * A call begins in the microtask after `start`, so that it overlaps what Blood does next. One that
 * is deferred right away, and that `waitUntil` refuses, never runs.
 */
export class PendingCalls {
  private readonly running = new Map<number, { result: Promise<Uint8Array>; drop: () => void }>()
  private last = 0
  private readonly call: HostCall
  private readonly waitUntil: (work: () => Promise<unknown>) => number
  private readonly available: (op: string, args: Record<string, unknown>) => boolean

  constructor(
    call: HostCall,
    waitUntil: (work: () => Promise<unknown>) => number,
    available: (op: string, args: Record<string, unknown>) => boolean,
  ) {
    this.call = call
    this.waitUntil = waitUntil
    this.available = available
  }

  /** The call's ID, or 0 when the binding it names does not exist. */
  start(op: string, args: Record<string, unknown>, body: Uint8Array): number {
    if (!this.available(op, args)) return 0
    const gate = Promise.withResolvers<void>()
    const result = gate.promise.then(() => this.call(op, args, body))
    // Blood reads the outcome later; until then a rejection is not an unhandled one.
    result.catch(() => undefined)
    let dropped = false
    queueMicrotask(() => {
      if (!dropped) gate.resolve()
    })
    const id = ++this.last
    this.running.set(id, { result, drop: () => void (dropped = true) })
    return id
  }

  private take(id: number) {
    const running = this.running.get(id)
    this.running.delete(id)
    return running
  }

  finish(id: number): Promise<Uint8Array> {
    const running = this.take(id)
    if (!running)
      return Promise.reject(id ? new Error('Unknown call') : new MissingBinding('Missing binding'))
    return running.result
  }

  defer(id: number): number {
    const running = this.take(id)
    if (!running) return id ? -1 : -2
    const code = this.waitUntil(() => running.result)
    if (code !== 0) running.drop()
    return code
  }
}
