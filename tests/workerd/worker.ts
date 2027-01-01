import { createWorker } from '../../js/worker.ts'
import mod from './app.wasm'

export default createWorker(mod)
