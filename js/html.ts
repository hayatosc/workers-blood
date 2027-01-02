import { isUnsigned, decodeWireText, positiveU32, utf8ByteLength } from './abi.ts'
import { cancelUnused, isRecord, json, readerStream, type Invocation } from './invocation.ts'

type TextOp = 'setInnerContent' | 'prepend' | 'append' | 'before' | 'after' | 'replace'
type RewriterElement = Record<TextOp, (text: string, options: { html: false }) => void> & {
  onEndTag(handler: () => void): void
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  remove(): void
  removeAndKeepContent(): void
}

type Handler = (element: RewriterElement) => void

declare class HTMLRewriter {
  on(
    selector: string,
    handlers: { element: Handler; text?: (chunk: { text: string }) => void },
  ): this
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

function htmlSelector(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Invalid HTML selector')
  return value
}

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
  if (!positiveU32(id)) throw new TypeError('Invalid HTML stream')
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

function attributeQueries(queries: unknown[]) {
  const columns = queries.map((query, index) => {
    if (!isRecord(query) || Object.keys(query).length !== 2)
      throw new TypeError('Invalid HTML attribute query')
    return { selector: htmlSelector(query.selector), name: attribute(query.name), index }
  })
  return Map.groupBy(columns, (col) => col.selector)
}

async function inspectHtml(
  ctx: Invocation,
  id: unknown,
  register: (rewriter: HTMLRewriter, stop: () => void) => void,
) {
  const reader = ctx.streams.take(htmlStreamId(id)).getReader()
  const source = readerStream(reader)
  try {
    const rewriter = new HTMLRewriter()
    register(rewriter, () => void reader.cancel().catch(() => undefined))
    await transform(source, rewriter).pipeTo(new WritableStream<Uint8Array>())
  } catch (error) {
    void cancelUnused(source)
    throw error
  }
}

export async function htmlText(args: Record<string, unknown>, ctx: Invocation) {
  const { limit } = args
  let matched = false
  let done = false
  let size = 0
  let overflow: number | undefined
  let text = ''
  await inspectHtml(ctx, args.id, (rewriter, stop) => {
    const selector = htmlSelector(args.selector)
    if (!isUnsigned(limit)) throw new TypeError('Invalid HTML text limit')
    const scratch = new Uint8Array(Math.max(4, Math.min(limit, 4096)))
    const finish = () => {
      if (done) return
      done = true
      stop()
    }
    rewriter.on(selector, {
      element(element) {
        if (matched) return
        matched = true
        try {
          element.onEndTag(finish)
        } catch (error) {
          if (!(error instanceof TypeError) || !error.message.endsWith('No end tag.')) throw error
          finish()
        }
      },
      text(chunk) {
        if (!matched || done || !chunk.text) return
        const remaining = limit - size
        const bytes =
          chunk.text.length > remaining ? remaining + 1 : utf8ByteLength(chunk.text, scratch)
        if (bytes > remaining) {
          overflow = limit + 1
          finish()
          return
        }
        text += chunk.text
        size += bytes
      },
    })
  })
  if (overflow !== undefined) return json({ kind: 'tooLarge', size: overflow })
  return json(matched ? { kind: 'found', text } : null)
}

export async function htmlAttribute(
  args: Record<string, unknown>,
  ctx: Invocation,
  body?: Uint8Array,
) {
  let values: (string | null)[] = []
  await inspectHtml(ctx, args.id, (rewriter, stop) => {
    if (body === undefined) {
      const { limit = 1 } = args
      if (!positiveU32(limit)) throw new TypeError('Invalid HTML match limit')
      const name = attribute(args.name)
      rewriter.on(htmlSelector(args.selector), {
        element(element) {
          if (values.length === limit) return
          const value = element.getAttribute(name)
          if (value !== null && values.push(value) === limit) stop()
        },
      })
      return
    }
    const queries: unknown = JSON.parse(decodeWireText(body))
    if (!Array.isArray(queries)) throw new TypeError('Invalid HTML attribute queries')
    if (!queries.length) {
      stop()
      return
    }
    values = Array.from(queries, () => null)
    let remaining = queries.length
    for (const [selector, columns] of attributeQueries(queries)) {
      const names = Map.groupBy(columns, (col) => col.name)
      rewriter.on(selector, {
        element(element) {
          for (const [name, indexes] of names) {
            const value = element.getAttribute(name)
            if (value === null) continue
            for (const { index } of indexes) values[index] = value
            names.delete(name)
            remaining -= indexes.length
            if (!remaining) stop()
          }
        },
      })
    }
  })
  return json(body || args.limit !== undefined ? values : (values[0] ?? null))
}

export function rewriteHtml(stream: unknown, body: Uint8Array, ctx: Invocation): Uint8Array {
  const id = htmlStreamId(stream)
  const signal = ctx.streams.signal(id)
  const source = ctx.streams.takeForTransform(id)
  try {
    const rules: unknown = JSON.parse(decodeWireText(body))
    if (!Array.isArray(rules)) throw new TypeError('Invalid HTML rules')
    if (!rules.length) return json(ctx.streams.add(source, signal))
    const rewriter = new HTMLRewriter()
    for (const rule of rules) {
      if (!isRecord(rule) || Object.keys(rule).length !== 2)
        throw new TypeError('Invalid HTML rule')
      rewriter.on(htmlSelector(rule.selector), { element: handler(rule.action) })
    }
    const output = transform(source, rewriter)
    return json(ctx.streams.add(output, signal))
  } catch (error) {
    void cancelUnused(source)
    throw error
  }
}
