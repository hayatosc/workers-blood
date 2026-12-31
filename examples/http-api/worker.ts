import { DurableObject, WorkflowEntrypoint } from 'cloudflare:workers'
import { createWorker } from '../../js/worker.ts'
import mod from './dist/app.wasm'

export class Echo extends DurableObject {
  fetch(req: Request): Response {
    return new Response(new URL(req.url).pathname, {
      headers: { 'x-object-id': this.ctx.id.toString() },
    })
  }
}

export class GreetingWorkflow extends WorkflowEntrypoint {
  override run(event: { payload: { name: string } }) {
    return Promise.resolve({ message: `Hello, ${event.payload.name}!` })
  }
}

export default createWorker(mod)
