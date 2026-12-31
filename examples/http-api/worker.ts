import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint, exports } from 'cloudflare:workers'
import { createWorker, type ExecutionContextLike, type WorkerEnv } from '../../js/worker.ts'
import mod from './dist/app.wasm'

export class Echo extends DurableObject {
  fetch(req: Request): Response {
    return new Response(new URL(req.url).pathname, {
      headers: { 'x-object-id': this.ctx.id.toString() },
    })
  }
}

export class Greeter extends WorkerEntrypoint {
  greet(name: string) {
    const { props } = this.ctx
    if (
      !props ||
      typeof props !== 'object' ||
      !('prefix' in props) ||
      typeof props.prefix !== 'string'
    )
      throw new Error('Missing prefix')
    return `${props.prefix}, ${name}!`
  }
}

export class GreetingWorkflow extends WorkflowEntrypoint {
  override run(event: { payload: { name: string } }) {
    return Promise.resolve({ message: `Hello, ${event.payload.name}!` })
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
