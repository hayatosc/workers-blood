import { isRecord, json } from './invocation.ts'
import { decodeWireText } from './abi.ts'

const MAX_MESSAGE_LENGTH = 2000

function field(error: object, key: string): unknown {
  try {
    return key in error ? Reflect.get(error, key) : undefined
  } catch {
    return undefined
  }
}

/** The one shape a failed host operation crosses the Wasm boundary in (`workers.Failure`). */
export function encodeFailure(error: unknown): Uint8Array {
  if (typeof error !== 'object' || error === null)
    return json({ name: 'Error', message: String(error).slice(0, MAX_MESSAGE_LENGTH) })
  const name = field(error, 'name')
  const message = field(error, 'message')
  const status = field(error, 'status')
  return json({
    name: typeof name === 'string' && name ? name.slice(0, 100).toWellFormed() : 'Error',
    message: typeof message === 'string' ? message.slice(0, MAX_MESSAGE_LENGTH).toWellFormed() : '',
    status:
      typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
        ? status
        : null,
    // An overloaded Durable Object asks callers not to come straight back.
    retryable: field(error, 'retryable') === true && field(error, 'overloaded') !== true,
  })
}

/** The `Error` a Blood handler failed with, carrying the same fields back to its caller. */
export function decodeFailure(bytes: Uint8Array): Error {
  const failure: unknown = JSON.parse(decodeWireText(bytes))
  if (!isRecord(failure) || typeof failure.message !== 'string')
    throw new TypeError('Invalid failure')
  const error = new Error(failure.message)
  if (typeof failure.name === 'string') error.name = failure.name
  return Object.assign(error, {
    ...(typeof failure.status === 'number' && { status: failure.status }),
    ...(failure.retryable === true && { retryable: true }),
  })
}

/** Answers a failed event without its reason. The log line carries the reason under the same ray. */
export function internalErrorResponse(request: Request, error: unknown): Response {
  const ray = request.headers.get('cf-ray') ?? crypto.randomUUID()
  console.error(`ray: ${ray}`, error)
  return new Response(request.method === 'HEAD' ? null : `Internal Server Error\nray: ${ray}\n`, {
    status: 500,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}
