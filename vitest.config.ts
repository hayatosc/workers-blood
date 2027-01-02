import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

const globalSetup = './tests/workerd/build.ts'
const bridgeTests = 'js/bridge.test.ts'
const networkTests = 'js/network.test.ts'
const examples = [
  'chat',
  'checkout',
  'd1-todos',
  'hello-kv',
  'http-api',
  'inbox',
  'queue-fetch',
  'r2-objects',
  'visits',
]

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
      { test: { name: 'cli', include: ['cli/**/*.test.ts'] } },
      { test: { name: 'refusals', include: ['tests/refusals/*.test.ts'] } },
      { test: { name: 'docs', include: ['tests/docs/*.test.ts'] } },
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
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            config: './tests/workerd/app/cloudflare.config.ts',
            miniflare: {
              workflows: {
                TEST_CHECKOUT: { name: 'workers-blood-app-checkout', className: 'Checkout' },
              },
            },
          }),
        ],
        test: { name: 'app', globalSetup, include: ['tests/workerd/app/*.test.ts'] },
      },
      ...examples.flatMap((app) => {
        const project = (name: string, ...include: string[]) => ({
          plugins: [
            cloudflareTest({
              remoteBindings: false,
              config: `./examples/${app}/cloudflare.config.ts`,
            }),
          ],
          test: { name, globalSetup, include },
        })
        const example = `examples/${app}/worker.test.ts`
        const integration = `tests/integration/${app}.test.ts`
        return app === 'r2-objects' || app === 'hello-kv'
          ? [project(app, example), project(`${app}-integration`, integration)]
          : [project(app, example, integration)]
      }),
    ],
  },
})
