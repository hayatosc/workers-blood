import { DurableObject, exports } from 'cloudflare:workers'
import {
  createDurableObjectFetch,
  createWorker,
  type ExecutionContextLike,
  type WorkerEnv,
} from '../../js/worker.ts'
import mod from './dist/app.wasm'

const fetchTodos = createDurableObjectFetch(mod)

export class TodoObject extends DurableObject<WorkerEnv> {
  fetch(request: Request): Promise<Response> {
    return fetchTodos(request, this.env, this.ctx)
  }
}

const worker = createWorker(mod)

export default {
  ...worker,
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike) {
    return worker.fetch(request, { ...env, TODO_OBJECT: exports.TodoObject }, ctx)
  },
}
