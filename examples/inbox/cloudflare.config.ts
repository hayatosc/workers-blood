import { bindings, defineConfig, triggers } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-inbox',
    compatibilityDate: '2026-09-23',
    entrypoint: './dist/worker.mjs',
    env: {
      AI: bindings.ai(),
      INBOX: bindings.kv(),
      TEAM: bindings.text('team@example.com'),
    },
    triggers: [triggers.email({ addresses: ['support@example.com'] })],
  },
})
