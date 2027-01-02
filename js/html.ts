import { isUnsigned, decodeWireText, positiveU32, utf8ByteLength } from './abi.ts'
import { cancelUnused, isRecord, json, readerStream, type Invocation } from './invocation.ts'

type TextOp = 'setInnerContent' | 'prepend' | 'append' | 'before' | 'after' | 'replace'
type RewriterElement = Record<TextOp, (text: string, options: { html: boolean }) => void> & {
  readonly tagName: string
  readonly attributes: Iterable<[string, string]>
  onEndTag(handler: () => void): void
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  remove(): void
  removeAndKeepContent(): void
}

type Handler = (element: RewriterElement) => void | Promise<void>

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
const htmlOps = new Map<string, TextOp>([
  ['setHtml', 'setInnerContent'],
  ['prependHtml', 'prepend'],
  ['appendHtml', 'append'],
  ['beforeHtml', 'before'],
  ['afterHtml', 'after'],
  ['replaceHtml', 'replace'],
])

function attribute(name: unknown) {
  if (typeof name !== 'string' || !name || /[\p{Cc}\p{Noncharacter_Code_Point} "'/>=]/u.test(name))
    throw new TypeError('Invalid HTML attribute name')
  return name
}

function handler(action: unknown): (element: RewriterElement) => void {
  if (!isRecord(action) || typeof action.op !== 'string') throw new TypeError('Invalid HTML action')
  const fields = Object.keys(action).length
  const op = textOps.get(action.op)
  if (op) {
    const text = action.text
    if (fields !== 2 || typeof text !== 'string') throw new TypeError('Invalid HTML text')
    return (element) => element[op](text, { html: false })
  }
  const rawOp = htmlOps.get(action.op)
  if (rawOp) {
    const html = action.html
    if (fields !== 2 || typeof html !== 'string') throw new TypeError('Invalid HTML markup')
    return (element) => element[rawOp](html, { html: true })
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
  const groups = new Map<string, Map<string, number[]>>()
  for (const [index, query] of queries.entries()) {
    if (!isRecord(query) || Object.keys(query).length !== 2)
      throw new TypeError('Invalid HTML attribute query')
    const { selector } = query
    if (typeof selector !== 'string' || !selector.trim())
      throw new TypeError('Invalid HTML selector')
    const name = attribute(query.name)
    let names = groups.get(selector)
    if (!names) {
      names = new Map()
      groups.set(selector, names)
    }
    const indexes = names.get(name)
    if (indexes) indexes.push(index)
    else names.set(name, [index])
  }
  return groups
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
  const { selector, limit } = args
  let matched = false
  let done = false
  let size = 0
  let overflow: number | undefined
  let text = ''
  await inspectHtml(ctx, args.id, (rewriter, stop) => {
    if (typeof selector !== 'string' || !selector.trim())
      throw new TypeError('Invalid HTML selector')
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
    const queries: unknown = body
      ? JSON.parse(decodeWireText(body))
      : [{ selector: args.selector, name: args.name }]
    if (!Array.isArray(queries)) throw new TypeError('Invalid HTML attribute queries')
    if (!queries.length) {
      stop()
      return
    }
    values = Array.from(queries, () => null)
    let remaining = queries.length
    for (const [selector, names] of attributeQueries(queries)) {
      rewriter.on(selector, {
        element(element) {
          for (const [name, indexes] of names) {
            const value = element.getAttribute(name)
            if (value === null) continue
            for (const index of indexes) values[index] = value
            names.delete(name)
            remaining -= indexes.length
            if (!remaining) stop()
          }
        },
      })
    }
  })
  return json(body ? values : values[0])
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
    void cancelUnused(source)
    throw error
  }
}

interface Visit {
  readonly info: Uint8Array
  readonly settle: (actions: readonly ((element: RewriterElement) => void)[]) => void
}

interface PageWriter {
  /** Ends when the whole page has gone. */
  writeStream(output: ReadableStream<Uint8Array>): Promise<void>
  abort(reason: unknown): Promise<void>
}

/** Hands each matched element to Blood and holds the parser until Blood has answered. */
export class HtmlVisits {
  private arrival = Promise.withResolvers<Visit>()
  /** Settles once: the whole page has gone, or it broke off. */
  private readonly sent: Promise<undefined>
  private current: Visit | undefined

  private readonly writer: PageWriter

  constructor(source: ReadableStream<Uint8Array>, selectors: unknown, writer: PageWriter) {
    this.writer = writer
    try {
      if (!Array.isArray(selectors) || !selectors.length)
        throw new TypeError('Missing HTML selector')
      const rewriter = new HTMLRewriter()
      for (const [index, selector] of selectors.entries()) {
        if (typeof selector !== 'string' || !selector.trim())
          throw new TypeError('Invalid HTML selector')
        rewriter.on(selector, { element: (element) => this.visit(index, element) })
      }
      this.sent = writer.writeStream(transform(source, rewriter)).then(() => undefined)
    } catch (error) {
      void cancelUnused(source)
      throw error
    }
    this.sent.catch(() => undefined)
  }

  private async visit(selector: number, element: RewriterElement) {
    const answer = Promise.withResolvers<readonly ((element: RewriterElement) => void)[]>()
    const attributes = Array.from(element.attributes, ([name, value]) => ({ name, value }))
    const info = json({ selector, tag: element.tagName, attributes })
    this.arrival.resolve({ info, settle: answer.resolve })
    for (const apply of await answer.promise) apply(element)
  }

  /** Applies `actions` to the element handed out last, and returns the next one or JSON null. */
  async next(actions: Uint8Array): Promise<Uint8Array> {
    const { current } = this
    if (current) {
      try {
        const list: unknown = JSON.parse(decodeWireText(actions))
        if (!Array.isArray(list)) throw new TypeError('Invalid HTML actions')
        const apply = list.map(handler)
        this.arrival = Promise.withResolvers()
        current.settle(apply)
      } catch (error) {
        await this.stop(error)
        throw error
      }
    }
    this.current = await Promise.race([this.arrival.promise, this.sent])
    return this.current?.info ?? json(null)
  }

  /** Breaks the page off, since the element handed out last gets no answer. */
  async stop(reason: unknown): Promise<void> {
    await this.writer.abort(reason).catch(() => undefined)
    this.current?.settle([])
  }
}
