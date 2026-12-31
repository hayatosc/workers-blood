import {
  DurableObject,
  WorkerEntrypoint,
  WorkflowEntrypoint,
  exports,
  type WorkflowStep,
} from 'cloudflare:workers'
import {
  createRpcHandler,
  createWorkflowStep,
  createWorker,
  type ExecutionContextLike,
  type WorkerEnv,
} from '../../js/worker.ts'
import mod from './dist/app.wasm'

export class Echo extends DurableObject {
  fetch(req: Request): Response {
    return new Response(new URL(req.url).pathname, {
      headers: { 'x-object-id': this.ctx.id.toString() },
    })
  }
}

const rpc = createRpcHandler(mod)

export class Greeter extends WorkerEntrypoint<WorkerEnv> {
  async greet(name: string): Promise<string> {
    const message = await rpc({ name }, this.env, this.ctx)
    if (typeof message !== 'string') throw new TypeError('Expected a greeting')
    return message
  }
}

const greetingStep = createWorkflowStep(mod)

export class GreetingWorkflow extends WorkflowEntrypoint<WorkerEnv> {
  override run(event: { payload: { name: string } }, step: WorkflowStep) {
    return step.do('Build greeting', (context) =>
      greetingStep(event.payload, context, this.env, this.ctx),
    )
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
