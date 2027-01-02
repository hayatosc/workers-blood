import { json, MissingBinding, timeoutMs, type Invocation } from './invocation.ts'

export function abortSignal(ctx: Invocation, id: unknown): AbortSignal {
  const value = ctx.value(id)
  if (value instanceof AbortController) return value.signal
  if (!(value instanceof AbortSignal)) throw new TypeError('Invalid abort signal')
  return value
}

/** `workers.host.AbortSignal` and `AbortController`. */
export function runAbortCall(op: string, args: Record<string, unknown>, ctx: Invocation) {
  switch (op) {
    case 'abort.request': {
      const signal = ctx.request?.signal
      if (!signal) throw new MissingBinding('Missing incoming request signal')
      return json(ctx.save(signal))
    }
    case 'abort.timeout': {
      const timeout = timeoutMs(args.timeout_ms, 'signal')
      if (timeout === undefined) throw new TypeError('Missing signal timeout')
      return json(ctx.save(AbortSignal.timeout(timeout)))
    }
    case 'abort.any': {
      if (!Array.isArray(args.ids)) throw new TypeError('Invalid abort signals')
      return json(ctx.save(AbortSignal.any(args.ids.map((id) => abortSignal(ctx, id)))))
    }
    case 'abort.controller':
      return json(ctx.save(new AbortController()))
    case 'abort.abort': {
      const controller = ctx.value(args.id)
      if (!(controller instanceof AbortController)) throw new TypeError('Invalid abort controller')
      controller.abort(
        typeof args.reason === 'string' ? new DOMException(args.reason, 'AbortError') : undefined,
      )
      return new Uint8Array()
    }
    case 'abort.aborted':
      return json(abortSignal(ctx, args.id).aborted)
    default:
      throw new Error('Unknown abort operation')
  }
}
