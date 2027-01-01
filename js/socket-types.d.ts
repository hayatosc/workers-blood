declare module 'cloudflare:sockets' {
  export interface Socket {
    readonly protocol?: 'tcp' | 'udp'
    readonly readable: ReadableStream<Uint8Array>
    readonly writable: WritableStream<Uint8Array>
    readonly opened: Promise<{ localAddress?: string; remoteAddress?: string }>
    readonly closed: Promise<void>
    close(): Promise<void>
    startTls(): Socket
  }

  export function connect(
    address: string,
    options: { secureTransport: 'off' | 'on' | 'starttls'; allowHalfOpen: boolean },
  ): Socket
}
