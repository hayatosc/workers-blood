import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

const globalSetup = './tests/workerd/build.ts'
const bridgeTests = 'js/bridge.test.ts'
const networkTests = 'js/network.test.ts'
const examples = ['hello-kv', 'http-api', 'd1-todos', 'queue-fetch', 'r2-objects']

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'js',
          include: ['js/**/*.test.ts'],
          exclude: [bridgeTests, networkTests],
        },
      },
      { test: { name: 'js-bridge', globalSetup, include: [bridgeTests] } },
      { test: { name: 'js-network', globalSetup, include: [networkTests] } },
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
          globalSetup,
          include: ['tests/workerd/*.test.ts'],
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
          globalSetup,
          include: ['tests/workerd/http/*.test.ts'],
        },
      },
      ...examples.map((name) => ({
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: `./examples/${name}/cloudflare.config.ts`,
          }),
        ],
        test: {
          name,
          globalSetup,
          include: [`examples/${name}/worker.test.ts`, `tests/integration/${name}.test.ts`],
        },
      })),
    ],
  },
})
