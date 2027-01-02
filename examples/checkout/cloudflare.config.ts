import { bindings, defineConfig, exports } from 'cf/config'

const worker = 'workers-blood-checkout'
const name = 'workers-blood-orders'

export default defineConfig({
  worker: {
    name: worker,
    compatibilityDate: '2026-09-23',
    entrypoint: './dist/worker.mjs',
    exports: {
      Prices: exports.worker(),
      Checkout: exports.workflow({ name }),
    },
    env: {
      Prices: bindings.worker({ worker, exportName: 'Prices' }),
      ORDERS: bindings.workflow({ worker, name, exportName: 'Checkout' }),
    },
  },
})
