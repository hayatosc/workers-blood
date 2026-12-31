import { DurableObject, exports } from 'cloudflare:workers'
import {
  createDurableObjectAlarm,
  createDurableObjectFetch,
  type DurableAlarmInfoLike,
  createWorker,
  type ExecutionContextLike,
  type WorkerEnv,
} from '../../js/worker.ts'
import mod from './dist/app.wasm'

const fetchJob = createDurableObjectFetch(mod)
const alarmJob = createDurableObjectAlarm(mod)

export class JobObject extends DurableObject<WorkerEnv> {
  describe(job: { task: string }) {
    return { id: this.ctx.id.toString(), task: job.task }
  }

  alarm(info?: DurableAlarmInfoLike): Promise<void> {
    return alarmJob(info, this.env, this.ctx)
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
