# Limits

Cloudflare's own [limits](https://developers.cloudflare.com/workers/platform/limits/) apply to every Worker. These are the ones a Worker in Blood meets in its own way.

## Memory

Every event that runs at the same time has a Wasm instance of its own, and all of them share the isolate's memory with JavaScript. Linear memory grows and never shrinks. The SDK keeps up to 16 idle instances for the next events and drops those that grew past 32 MiB.

Large bodies are best left as streams. `on_fetch` reads a whole request body into memory, and answers 413 above 16 MiB unless you pass another `max_body`. `on_stream` reads nothing until you do.

## CPU time

The runtime ends an event that uses up its CPU time. Waiting for a call costs none. Shortly before the end it leaves a warning, which `workers.host.near_cpu_limit()` reads. A long loop can ask for it between steps, save how far it got and leave the rest to a queue or an alarm.

```blood
namespace my_worker

/// Works through `items` and returns the first one it did not get to.
pub fn work(items: [str], step: str -> () from { step }) -> Option<u64> needs { workers.host.Host } fails { workers.host.CallError } {
    for i in 0u64..items.len() {
        if workers.host.near_cpu_limit()? { return .Some(i) }
        step(items[i])
    }
    .None
}
```

The warning needs the `__instance_signal` export that `workers-blood build` adds. Without it the function fails with `CallError.MissingBinding`.

## Overlapping calls

At most six connections of one event can wait for response headers at the same time. Further `start_fetch` calls begin as earlier ones are answered.

## Size

`workers-blood build` runs `wasm-opt -Oz` and minifies the JavaScript module, and prints the size of both files. `provide { workers.host.Live }` names every layer, and the compiler drops those that nothing needs.

## Numbers in JSON

JavaScript reads JSON numbers as doubles. Send identifiers above 2<sup>53</sup> as strings when JavaScript is on the other side.

## Not supported

- State that lives as long as a Durable Object. Each event of an object gets an instance that may have served another.
- `tailStream` and `test` events.
- D1's `dump()`, `DigestStream` (use `std.crypto`) and Containers.
