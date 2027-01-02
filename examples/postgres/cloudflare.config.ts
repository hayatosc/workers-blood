import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-postgres',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.ts',
    env: {
      DB: bindings.hyperdrive({
        id: 'replace-with-your-hyperdrive-id',
        dev: { connectionString: 'postgres://postgres:postgres@127.0.0.1:5432/postgres' },
      }),
    },
  },
})
