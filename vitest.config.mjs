import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'js',
          include: ['js/**/*.test.mjs'],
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
          include: ['examples/hello-kv/**/*.test.mjs'],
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
          include: ['examples/http-api/**/*.test.mjs'],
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
          include: ['examples/d1-todos/**/*.test.mjs'],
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
          include: ['examples/queue-fetch/**/*.test.mjs'],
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
          include: ['examples/r2-objects/**/*.test.mjs'],
        },
      },
    ],
  },
})
