import { decodeWireText } from './abi.ts'
import { cancelUnused, isRecord, json, readerStream, type Invocation } from './invocation.ts'

type TextOp = 'setInnerContent' | 'prepend' | 'append' | 'before' | 'after' | 'replace'
type RewriterElement = Record<TextOp, (text: string, options: { html: false }) => void> & {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  remove(): void
  removeAndKeepContent(): void
}

type Handler = (element: RewriterElement) => void

declare class HTMLRewriter {
  on(selector: string, handlers: { element: Handler }): this
  transform(response: Response): Response
}

const textOps = new Map<string, TextOp>([
  ['setText', 'setInnerContent'],
  ['prependText', 'prepend'],
  ['appendText', 'append'],
  ['beforeText', 'before'],
  ['afterText', 'after'],
  ['replaceText', 'replace'],
])

function attribute(name: unknown) {
  if (typeof name !== 'string' || !name || /[\p{Cc}\p{Noncharacter_Code_Point} "'/>=]/u.test(name))
    throw new TypeError('Invalid HTML attribute name')
  return name
}

function handler(action: unknown): Handler {
  if (!isRecord(action) || typeof action.op !== 'string') throw new TypeError('Invalid HTML action')
  const fields = Object.keys(action).length
  const op = textOps.get(action.op)
  if (op) {
    const text = action.text
    if (fields !== 2 || typeof text !== 'string') throw new TypeError('Invalid HTML text')
    return (element) => element[op](text, { html: false })
  }
  if (action.op === 'setAttribute' && fields === 3 && typeof action.value === 'string') {
    const name = attribute(action.name)
    const value = action.value
    return (element) => element.setAttribute(name, value)
  }
  if (action.op === 'removeAttribute' && fields === 2) {
    const name = attribute(action.name)
    return (element) => element.removeAttribute(name)
  }
  if (action.op === 'remove' && fields === 1) return (element) => element.remove()
  if (action.op === 'unwrap' && fields === 1) return (element) => element.removeAndKeepContent()
  throw new TypeError('Invalid HTML action')
}

function htmlStreamId(id: unknown) {
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > 0xffff_ffff)
    throw new TypeError('Invalid HTML stream')
  return id
}

function transform(source: ReadableStream<Uint8Array>, rewriter: HTMLRewriter) {
  const response = new Response(source, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })
  const output = rewriter.transform(response).body
  if (!output) throw new TypeError('Missing HTML transform output')
  return output
}

export async function htmlAttribute(args: Record<string, unknown>, ctx: Invocation) {
  const reader = ctx.streams.take(htmlStreamId(args.id)).getReader()
  const source = readerStream(reader)
  try {
    const { selector } = args
    if (typeof selector !== 'string' || !selector.trim())
      throw new TypeError('Invalid HTML selector')
    const name = attribute(args.name)
    let value: string | null = null
    const rewriter = new HTMLRewriter().on(selector, {
      element(element) {
        if (value !== null) return
        value = element.getAttribute(name)
        if (value !== null) void reader.cancel().catch(() => undefined)
      },
    })
    await transform(source, rewriter).pipeTo(new WritableStream<Uint8Array>())
    return json(value)
  } catch (error) {
    await cancelUnused(source)
    throw error
  }
}

export async function rewriteHtml(
  stream: unknown,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  const id = htmlStreamId(stream)
  const signal = ctx.streams.signal(id)
  const source = ctx.streams.takeForTransform(id)
  try {
    const rules: unknown = JSON.parse(decodeWireText(body))
    if (!Array.isArray(rules)) throw new TypeError('Invalid HTML rules')
    if (!rules.length) return json(ctx.streams.add(source, signal))
    const rewriter = new HTMLRewriter()
    for (const rule of rules) {
      if (
        !isRecord(rule) ||
        Object.keys(rule).length !== 2 ||
        typeof rule.selector !== 'string' ||
        !rule.selector.trim()
      )
        throw new TypeError('Invalid HTML rule')
      rewriter.on(rule.selector, { element: handler(rule.action) })
    }
    const output = transform(source, rewriter)
    return json(ctx.streams.add(output, signal))
  } catch (error) {
    await cancelUnused(source)
    throw error
  }
}
