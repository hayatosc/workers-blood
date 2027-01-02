import {
  DurableObject,
  WorkerEntrypoint,
  WorkflowEntrypoint,
  exports,
  type WorkflowStep,
} from 'cloudflare:workers'
import {
  createRpcHandler,
  createWorkflow,
  type WorkflowEventLike,
  createWorker,
  type ExecutionContextLike,
  type WorkerEnv,
} from '../../../js/worker.ts'
import mod from './app.wasm'

export class Echo extends DurableObject {
  describeRequest(request: Request) {
    return Response.json({
      method: request.method,
      item: new URL(request.url).searchParams.get('item'),
      label: request.headers.get('x-label'),
      object: this.ctx.id.toString(),
    })
  }

  async measure(input: ReadableStream<Uint8Array>) {
    return (await new Response(input).bytes()).byteLength
  }

  download(size: number) {
    return new Blob([Uint8Array.from({ length: size }, (_, i) => i)]).stream()
  }

  snapshot(size: number) {
    return new Response(size ? this.download(size) : null, {
      status: size ? 200 : 204,
      headers: { 'x-snapshot-size': String(size) },
    })
  }

  fetch(req: Request): Response {
    return new Response(new URL(req.url).pathname, {
      headers: { 'x-object-id': this.ctx.id.toString() },
    })
  }
}

const rpc = createRpcHandler(mod)

export class Greeter extends WorkerEntrypoint<WorkerEnv> {
  relayRequest(request: Request) {
    return new Response(request.body, {
      status: 202,
      statusText: 'Relayed',
      headers: { 'x-rendered-by': request.method },
    })
  }

  async render(name: string, input?: ReadableStream<Uint8Array>) {
    const response = await rpc({ name, response: true }, this.env, this.ctx, input)
    if (!(response instanceof Response)) throw new TypeError('Expected a greeting response')
    return response
  }

  async download(name: string, input?: ReadableStream<Uint8Array>) {
    const body = await rpc({ name, stream: true }, this.env, this.ctx, input)
    if (!(body instanceof ReadableStream)) throw new TypeError('Expected a greeting stream')
    return body
  }

  async greet(name: string): Promise<string> {
    const message = await rpc({ name }, this.env, this.ctx)
    if (typeof message !== 'string') throw new TypeError('Expected a greeting')
    return message
  }
}

const runWorkflow = createWorkflow(mod)

export class GreetingWorkflow extends WorkflowEntrypoint<WorkerEnv> {
  override run(event: WorkflowEventLike, step: WorkflowStep) {
    return runWorkflow(event, step, this.env, this.ctx)
  }
}

const worker = createWorker(mod)

export default {
  ...worker,
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike) {
    return worker.fetch(
      request,
      { ECHO: exports.Echo, GREETINGS: exports.GreetingWorkflow, ...env },
      ctx,
    )
  },
}
