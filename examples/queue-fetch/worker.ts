import { DurableObject, exports } from 'cloudflare:workers'
import {
  createDurableObjectFetch,
  createWorker,
  type ExecutionContextLike,
  type WorkerEnv,
} from '../../js/worker.ts'
import mod from './dist/app.wasm'

const fetchJob = createDurableObjectFetch(mod)

export class JobObject extends DurableObject<WorkerEnv> {
  describe(job: { task: string }) {
    return { id: this.ctx.id.toString(), task: job.task }
  }

  fetch(request: Request): Promise<Response> {
    return fetchJob(request, this.env, this.ctx)
  }
}

const worker = createWorker(mod)

export default {
  ...worker,
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike) {
    return worker.fetch(request, { ...env, JOB_OBJECT: exports.JobObject }, ctx)
  },
}
