import { createWorker } from '../../js/worker.mjs'
import mod from './dist/app.wasm'

export default createWorker(mod)
