import { json, type Invocation } from './invocation.ts'

export interface EmailMessageLike {
  readonly from: string
  readonly to: string
  readonly headers: Pick<Headers, 'get'>
  readonly raw: ReadableStream<Uint8Array>
  readonly rawSize: number
  readonly canBeForwarded?: boolean
  setReject(reason: string): void
  forward(destination: string): Promise<unknown>
}

function singleLine(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !value.includes('\r') &&
    !value.includes('\n') &&
    !value.includes('\0')
  )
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
        const { destination } = args
        if (!this.canForward) throw new Error('Email cannot be forwarded')
        if (!singleLine(destination) || !destination.trim())
          throw new TypeError('Invalid email destination')
        this.action = () => this.message.forward(destination)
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
