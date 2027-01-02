# Deploying

A project deploys two files: the Wasm module and the JavaScript module that the SDK generates around it. `cloudflare.config.ts` names the JavaScript module as `entrypoint`.

## With the CLI

The CLI is the npm package `@hayatosc/workers-blood`. Until its first release, `bun run build:cli` in a checkout of this repository makes `cli/main.mjs`, which `node` runs.

`workers-blood build` makes both files in `build/`.

1. It builds the Wasm entry, which is the package whose manifest has `--allow-undefined`.
2. It runs the native `main` that writes `worker.mjs`.
3. It compares `@workers.binding` names and exported classes with `cloudflare.config.ts`, and stops if they disagree.
4. It shrinks both files.

```sh
workers-blood build && cf deploy
```

`workers-blood check` does only the second and third step. `workers-blood dev` builds without shrinking, starts `cf dev` and builds again after every change to a `.blood` file. Options after `--` go to `cf dev`.

A project with several Wasm entries names the one to build with `--entry`, and its script with `--script`. `--mode` chooses the mode that `cloudflare.config.ts` is evaluated in.

## Without the CLI

The same steps are commands of `blood`. The [template](../_templates/cloudflare/worker-blood/package.json) has them in its `build` script. This leaves out the comparison, the shrinking and the CPU warning.

## Bindings and classes

`cloudflare.config.ts` decides which resource a name stands for. Blood only names it.

| In Blood                                                                           | In `cloudflare.config.ts`                                         |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `@workers.binding("NOTES")` with `@derive(workers.KvBinding)`                      | `env: { NOTES: bindings.kv() }`                                   |
| `@derive(workers.R2Binding)`, `QueueBinding`, `workers.d1.Binding`                 | `bindings.r2()`, `bindings.queue(...)`, `bindings.d1()`           |
| `@workers.binding("Room")` with `@derive(workers.DurableObject)` on `service Room` | `exports: { Room: exports.durableObject({ storage: 'sqlite' }) }` |
| `@derive(workers.Entrypoint)` on `service Prices`                                  | `exports: { Prices: exports.worker() }`                           |
| `@derive(workers.Workflow)` on `service Checkout`                                  | `exports: { Checkout: exports.workflow({ name }) }`               |

A Worker reaches the classes it exports itself under their own names, so they need no entry in `env`. A class of another Worker does.

The classes also have to be in the list that `workers.module_js` writes, as in [checkout](../examples/checkout/entrypoint/main.blood).

## Versions

Commit `package.lock`: it pins the SDK to one revision. Keep `workers`, `workers.d1` and `workers.http` on the same one. The [changelog](../CHANGELOG.md) says how to move between versions.
