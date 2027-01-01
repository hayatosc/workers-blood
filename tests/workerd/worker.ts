import { DurableObject, exports } from 'cloudflare:workers'
import {
  createDurableObjectAlarm,
  createDurableObjectFetch,
  createDurableObjectWebSocket,
  createRpcHandler,
  type DurableAlarmInfoLike,
  createWorker,
  type ExecutionContextLike,
  type WorkerEnv,
} from '../../js/worker.ts'
import mod from './app.wasm'

const fetchObject = createDurableObjectFetch(mod)
const jobSockets = createDurableObjectWebSocket(mod)
const alarmJob = createDurableObjectAlarm(mod)
const describeJob = createRpcHandler(mod)

export class TodoObject extends DurableObject<WorkerEnv> {
  fetch(request: Request): Promise<Response> {
    return fetchObject(request, this.env, this.ctx)
  }
}

export class JobObject extends DurableObject<WorkerEnv> {
  describe(job: { task: string }) {
    return describeJob(job, this.env, this.ctx)
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return jobSockets.message(socket, message, this.env, this.ctx)
  }

  webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    return jobSockets.close(socket, code, reason, wasClean, this.env, this.ctx)
  }

  webSocketError(socket: WebSocket): Promise<void> {
    return jobSockets.error(socket, this.env, this.ctx)
  }

  alarm(info?: DurableAlarmInfoLike): Promise<void> {
    return alarmJob(info, this.env, this.ctx)
  }

  fetch(request: Request): Promise<Response> {
    return fetchObject(request, this.env, this.ctx)
  }
}

const worker = createWorker(mod)

export default {
  ...worker,
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike) {
    return worker.fetch(
      request,
      { ...env, JOB_OBJECT: exports.JobObject, TODO_OBJECT: exports.TodoObject },
      ctx,
    )
  },
}
