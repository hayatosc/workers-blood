import { createWorker } from '../../js/worker.ts'
import mod from './dist/app.wasm'

export default createWorker(mod)
