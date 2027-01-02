import { bindings, defineConfig, exports, triggers } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-tests',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.ts',
    exports: {
      JobObject: exports.durableObject({ storage: 'sqlite' }),
      TodoObject: exports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      BUCKET: bindings.r2(),
      ARCHIVE: bindings.r2(),
      DB: bindings.d1(),
      KV: bindings.kv(),
      MAIL_RECIPIENT: bindings.text('inbox@example.com'),
      INBOX: bindings.kv(),
      JOBS: bindings.queue({ name: 'jobs' }),
    },
    triggers: [triggers.queue({ name: 'jobs' })],
  },
})
