# tao 0.38.0, patched for Anbo

Unchanged from the crates.io release except:

- `src/platform_impl/windows/event_loop/runner.rs` and `event_loop.rs`: the
  runner is shared through an `Arc`, not an `Rc`.
- `Cargo.toml`: no `[[example]]` entries; the examples are left out.

Why: `tauri-runtime-wry` kept tao's `EventLoopWindowTarget` in its `Context`
and marked that `Send`, and every `AppHandle`, window and webview handle cloned
it on whatever thread it was on. That made the `Rc`'s count a data race. Under
load a lost count reached zero, so the runner, its event buffer and its handler
were freed while the event loop ran on them. Dev died within 2 minutes of many
agents opening tabs on a busy machine, as an access violation or as
`STATUS_HEAP_CORRUPTION` (`anbo-dev.exe` round 82; a dump showed the runner's
block free on the heap and a zeroed `Message` read from its freed buffer).

tao 0.38.0 still has the `Rc`. Tauri 2.13.0 goes at the cause from its own side
(tauri-apps/tauri#15408, fixed by #15411): `tauri-runtime-wry`'s `Context` now
holds a `Weak` to the target and upgrades it on the main thread only, so the
`Rc` should no longer be cloned anywhere else. That has not been shown here:
round 82's load has not been run against a build with tao's own `Rc`. Drop this
copy and the `[patch.crates-io]` entry once that run holds, or once tao shares
the runner with an `Arc`. To move to a newer tao before that, copy its release
here and make the same change; `scripts/check-native-patches.mjs` fails if the
`Arc` goes missing or the lock file takes tao from the registry.
