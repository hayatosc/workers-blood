import { DurableObject, exports } from 'cloudflare:workers'
import { createWorker, type ExecutionContextLike, type WorkerEnv } from '../../js/worker.ts'
import mod from './dist/app.wasm'

export class JobObject extends DurableObject {
  describe(job: { task: string }) {
    return { id: this.ctx.id.toString(), task: job.task }
  }

  fetch(): Response {
    return new Response(this.ctx.id.toString())
  }
}

const worker = createWorker(mod)

export default {
  ...worker,
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike) {
    return worker.fetch(request, { ...env, JOB_OBJECT: exports.JobObject }, ctx)
  },
}
