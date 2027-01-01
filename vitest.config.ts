import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            config: './tests/workerd/cloudflare.config.ts',
            remoteBindings: false,
            miniflare: {
              queueProducers: { NAMES: 'names' },
              queueConsumers: { names: {} },
            },
          }),
        ],
        test: {
          name: 'workerd',
          globalSetup: './tests/workerd/build.ts',
          include: ['tests/workerd/*.test.ts'],
        },
      },
      {
        test: {
          name: 'js',
          globalSetup: './tests/workerd/build.ts',
          include: ['js/**/*.test.ts'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: './examples/hello-kv/cloudflare.config.ts',
          }),
        ],
        test: {
          name: 'hello-kv',
          include: ['examples/hello-kv/worker.test.ts', 'tests/integration/hello-kv.test.ts'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: './examples/http-api/cloudflare.config.ts',
          }),
        ],
        test: {
          name: 'http-api',
          include: ['examples/http-api/worker.test.ts', 'tests/integration/http-api.test.ts'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: './tests/workerd/http/cloudflare.config.ts',
            miniflare: {
              workflows: {
                TEST_GREETINGS: { name: 'workers-blood-greetings', className: 'GreetingWorkflow' },
              },
            },
          }),
        ],
        test: {
          name: 'http-host',
          globalSetup: './tests/workerd/build.ts',
          include: ['tests/workerd/http/*.test.ts'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: './examples/d1-todos/cloudflare.config.ts',
          }),
        ],
        test: {
          name: 'd1-todos',
          include: ['examples/d1-todos/worker.test.ts', 'tests/integration/d1-todos.test.ts'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: './examples/queue-fetch/cloudflare.config.ts',
          }),
        ],
        test: {
          name: 'queue-fetch',
          include: ['examples/queue-fetch/worker.test.ts', 'tests/integration/queue-fetch.test.ts'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: './examples/r2-objects/cloudflare.config.ts',
          }),
        ],
        test: {
          name: 'r2-objects',
          include: ['examples/r2-objects/worker.test.ts', 'tests/integration/r2-objects.test.ts'],
        },
      },
    ],
  },
})
