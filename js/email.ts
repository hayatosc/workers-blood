import { utf8ByteLength } from './abi.ts'
import { binding, decodePlainJson, isRecord, json, type Invocation } from './invocation.ts'

export interface EmailMessageLike {
  readonly from: string
  readonly to: string
  readonly headers: Pick<Headers, 'get'>
  readonly raw: ReadableStream<Uint8Array>
  readonly rawSize: number
  readonly canBeForwarded?: boolean
  setReject(reason: string): void
  forward(destination: string, headers?: Headers): Promise<unknown>
  reply?(message: ReturnType<typeof emailContent>): Promise<unknown>
}

function singleLine(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !value.includes('\r') &&
    !value.includes('\n') &&
    !value.includes('\0')
  )
}

const maxRecipients = 50
const maxAttachments = 32
const maxHeaderBytes = 16 * 1024
const maxStandardHeaders = 20
const maxSubjectChars = 998
const maxMessageBytes = 25 * 1024 * 1024

function emailField(value: unknown): value is string {
  return singleLine(value) && value.trim().length > 0
}

function isMailbox(email: unknown): email is string {
  if (typeof email !== 'string') return false
  const at = email.indexOf('@')
  if (at < 1 || at === email.length - 1 || at !== email.lastIndexOf('@') || /[,;<>]/u.test(email))
    return false
  for (let i = 0; i < email.length; i++) {
    const code = email.charCodeAt(i)
    if (code <= 32 || code === 127) return false
  }
  return true
}

function address(value: unknown) {
  if (!isRecord(value) || !isMailbox(value.email)) throw new TypeError('Invalid email address')
  const { email, name } = value
  if (name === undefined) return email
  if (!emailField(name)) throw new TypeError('Invalid email display name')
  return { email, name }
}

function emailParts(value: unknown) {
  if (!isRecord(value)) throw new TypeError('Invalid email body')
  const { format, text, html } = value
  switch (format) {
    case 'text':
      if (typeof text === 'string' && text && html === undefined) return { text }
      break
    case 'html':
      if (typeof html === 'string' && html && text === undefined) return { html }
      break
    case 'alternative':
      if (typeof text === 'string' && typeof html === 'string' && (text || html))
        return { text, html }
  }
  throw new TypeError('Invalid email body')
}

const standardHeaders = new Set([
  'in-reply-to',
  'references',
  'thread-index',
  'thread-topic',
  'list-unsubscribe',
  'list-unsubscribe-post',
  'list-id',
  'list-archive',
  'list-help',
  'list-owner',
  'list-post',
  'list-subscribe',
  'precedence',
  'auto-submitted',
  'content-language',
  'keywords',
  'comments',
  'importance',
  'priority',
  'sensitivity',
  'organization',
  'require-recipient-valid-since',
  'expires',
  'reply-by',
  'archived-at',
  'otp-token',
])

function emailHeaders(value: unknown) {
  if (value === undefined) return undefined
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid email headers')
  const encoder = new TextEncoder()
  const names = new Set<string>()
  const headers: Record<string, string> = {}
  let standard = 0
  let size = 0
  for (const [name, text] of Object.entries(value)) {
    if (name.length > 100 || !/^[a-zA-Z0-9_-]+$/u.test(name) || !emailField(text))
      throw new TypeError('Invalid email header')
    const key = name.toLowerCase()
    if (names.has(key)) throw new TypeError('Duplicate email header')
    names.add(key)
    if (!key.startsWith('x-') || key.length === 2) {
      if (!standardHeaders.has(key)) throw new TypeError('Unsupported email header')
      if (++standard > maxStandardHeaders) throw new TypeError('Too many standard email headers')
    }
    if (text.length > 2048) throw new TypeError('Email header value too large')
    const bytes = encoder.encode(text).length
    if (bytes > 2048) throw new TypeError('Email header value too large')
    size += name.length + bytes + 4
    if (size > maxHeaderBytes) throw new TypeError('Email headers too large')
    headers[name] = text
  }
  return names.size ? headers : undefined
}

function attachmentBytes(content: string) {
  if (/\s/u.test(content)) throw new TypeError('Invalid email attachment data')
  try {
    return Uint8Array.fromBase64(content, { lastChunkHandling: 'strict' })
  } catch {
    throw new TypeError('Invalid email attachment data')
  }
}

function attachment(value: unknown) {
  if (!isRecord(value)) throw new TypeError('Invalid email attachment')
  const { filename, mime_type: type, base64, content_id: contentId } = value
  if (!emailField(filename) || !emailField(type) || typeof base64 !== 'string')
    throw new TypeError('Invalid email attachment')
  if (contentId !== undefined && !emailField(contentId))
    throw new TypeError('Invalid attachment content ID')
  return { filename, type, base64, contentId }
}

function decodeAttachment({ filename, type, base64, contentId }: ReturnType<typeof attachment>) {
  const content = attachmentBytes(base64)
  if (contentId === undefined)
    return { filename, type, content, disposition: 'attachment' as const }
  return { filename, type, content, disposition: 'inline' as const, contentId }
}

function emailContent(value: unknown) {
  if (!isRecord(value)) throw new TypeError('Invalid email content')
  const { subject, sender, reply_to: replyTo, attachments: files = [] } = value
  if (
    !emailField(subject) ||
    subject.length > maxSubjectChars * 2 ||
    Array.from(subject).length > maxSubjectChars
  )
    throw new TypeError('Invalid email subject')
  const parts = emailParts(value.body)
  const headers = emailHeaders(value.headers)
  if (!Array.isArray(files) || files.length > maxAttachments)
    throw new TypeError('Invalid email attachments')
  const attachments = files.map(attachment)
  const remaining = attachments.reduce((limit, file) => limit - file.base64.length, maxMessageBytes)
  const length = (parts.text?.length ?? 0) + (parts.html?.length ?? 0)
  if (
    length > remaining ||
    (length * 3 > remaining &&
      utf8ByteLength(parts.text ?? '') + utf8ByteLength(parts.html ?? '') > remaining)
  )
    throw new TypeError('Email body too large')
  return {
    from: address(sender),
    subject,
    ...parts,
    ...(headers && { headers }),
    ...(attachments.length && { attachments: attachments.map(decodeAttachment) }),
    ...(replyTo !== undefined && { replyTo: address(replyTo) }),
  }
}

function outgoingEmail(body: Uint8Array) {
  const message: unknown = decodePlainJson(body)
  if (!isRecord(message)) throw new TypeError('Invalid outgoing email')
  const { to, cc, bcc } = message
  if (!Array.isArray(to) || !Array.isArray(cc) || !Array.isArray(bcc))
    throw new TypeError('Invalid email recipients')
  const count = to.length + cc.length + bcc.length
  if (!count || count > maxRecipients) throw new TypeError('Invalid email recipient count')
  return {
    ...emailContent(message.content),
    ...(to.length && { to: to.map(address) }),
    ...(cc.length && { cc: cc.map(address) }),
    ...(bcc.length && { bcc: bcc.map(address) }),
  }
}

function isEmailSender(
  value: unknown,
): value is { send(message: ReturnType<typeof outgoingEmail>): Promise<unknown> } {
  return isRecord(value) && typeof value.send === 'function'
}

export async function sendEmail(ctx: Invocation, name: unknown, body: Uint8Array) {
  const message = outgoingEmail(body)
  const sender = binding(ctx.env, name)
  if (!isEmailSender(sender)) throw new TypeError('Invalid email binding')
  let result: unknown
  try {
    result = await sender.send(message)
  } catch (error) {
    if (isRecord(error) && typeof error.code === 'string' && /^E_[A-Z0-9_]+$/u.test(error.code))
      return json({ code: error.code })
    throw error
  }
  if (!isRecord(result) || !emailField(result.messageId))
    throw new TypeError('Invalid email receipt')
  return json({ message_id: result.messageId })
}

function forwardHeaders(value: unknown) {
  if (value === undefined) return undefined
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid forwarding headers')
  const headers = new Headers()
  for (const [name, text] of Object.entries(value)) {
    if (!/^[Xx]-.+/u.test(name) || !singleLine(text) || headers.has(name))
      throw new TypeError('Invalid forwarding header')
    headers.set(name, text)
  }
  return headers
}

function forwardAction(message: EmailMessageLike, args: Record<string, unknown>) {
  if ('destination' in args && 'destinations' in args)
    throw new TypeError('Ambiguous email destinations')
  const values = 'destinations' in args ? args.destinations : [args.destination]
  if (!Array.isArray(values) || !values.length) throw new TypeError('Missing email destinations')
  const destinations = new Set<string>()
  for (const value of values) {
    if (!isMailbox(value) || destinations.has(value))
      throw new TypeError('Invalid email destination')
    destinations.add(value)
  }
  const headers = forwardHeaders(args.headers)
  return async () => {
    const attempts = Array.from(destinations, async (to) =>
      headers ? message.forward(to, new Headers(headers)) : message.forward(to),
    )
    const results = await Promise.allSettled(attempts)
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  }
}

export class EmailDelivery {
  readonly envelope: Uint8Array
  private readonly message: EmailMessageLike
  private readonly canForward: boolean
  private opened = false
  private action?: (() => unknown) | 'finished'

  constructor(message: EmailMessageLike) {
    const { from, to, rawSize, canBeForwarded } = message
    if (
      !singleLine(from) ||
      !singleLine(to) ||
      !to.trim() ||
      !Number.isSafeInteger(rawSize) ||
      rawSize < 0 ||
      (canBeForwarded !== undefined && typeof canBeForwarded !== 'boolean')
    )
      throw new TypeError('Invalid email envelope')
    this.message = message
    this.canForward = canBeForwarded !== false
    this.envelope = json({
      sender: from,
      recipient: to,
      raw_size: rawSize,
      can_be_forwarded: canBeForwarded ?? null,
    })
  }

  run(op: string, args: Record<string, unknown>, ctx: Invocation): Uint8Array {
    if (this.action) throw new Error('Email already handled')
    switch (op) {
      case 'email.header': {
        if (typeof args.name !== 'string') throw new TypeError('Invalid email header')
        return json(this.message.headers.get(args.name))
      }
      case 'email.raw': {
        if (this.opened) throw new Error('Email stream already taken')
        const raw = this.message.raw
        if (!(raw instanceof ReadableStream)) throw new TypeError('Invalid email stream')
        const handle = ctx.streams.add(raw)
        this.opened = true
        return json(handle)
      }
      case 'email.accept':
        this.action = () => undefined
        break
      case 'email.reject': {
        const { reason } = args
        if (!singleLine(reason) || !reason.trim()) throw new TypeError('Invalid rejection reason')
        this.action = () => this.message.setReject(reason)
        break
      }
      case 'email.forward': {
        if (!this.canForward) throw new Error('Email cannot be forwarded')
        this.action = forwardAction(this.message, args)
        break
      }
      case 'email.reply': {
        if (typeof this.message.reply !== 'function') throw new Error('Email reply unavailable')
        if ('to' in args || 'cc' in args || 'bcc' in args)
          throw new TypeError('A reply cannot override recipients')
        const content = emailContent(args)
        this.action = this.message.reply.bind(this.message, content)
        break
      }
      default:
        throw new TypeError('Unknown email operation')
    }
    return json(true)
  }

  async finish(): Promise<void> {
    const action = this.action
    if (action === 'finished') throw new Error('Email already handled')
    if (!action) throw new Error('Missing email disposition')
    this.action = 'finished'
    await action()
  }
}
