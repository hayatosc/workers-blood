import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-hello-kv',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.ts',
    env: {
      GREETING: bindings.text('Hello from Blood on Cloudflare Workers!'),
      KV: bindings.kv(),
      MAIL_RECIPIENT: bindings.text('inbox@example.com'),
      INBOX: bindings.kv(),
    },
  },
})
