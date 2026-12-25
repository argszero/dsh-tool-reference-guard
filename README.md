# @argszero/dsh-tool-reference-guard

Keep an Anthropic `in-history` request valid after a tool was added and then removed in the same session.

Answers [discussion #16500](https://github.com/deepseek-ai/deepseek-harness/discussions/16500).

## The problem this removes

When the set of tools changes mid-session, the agent loop logs a `developer/message` carrying `tool-addition` and `tool-removal` blocks. On a route that declares `toolUpdate: 'in-history'` (Anthropic), `projectToolUpdates` turns the folded tool history into declarations: tools present at the baseline stay immediate, tools added later become `{ ...tool, deferLoading: true }`.

The pi-ai adapter then:

- drops every `deferLoading` declaration from the top-level `tools` list it sends (`toolsOf`), and
- translates a `tool-removal` block into an Anthropic `tool_removal` block that names the tool through `tool_reference` (its `tool_addition` sibling carries an inline `tool_definition`, so only the removal dangles).

So after a tool is added and later removed, the request carries a `tool_removal` that references a name the top-level `tools` list no longer declares:

```
400 invalid_request_error
messages.699.content.0: tool_addition/tool_removal references unknown tool 'browser_back'
details.error_code: tool_reference_unresolved
```

Both the `messages.699` index on 0.3.0-rc.5 and the `tool_reference_unresolved` code come from the wire block. Every later turn of that session fails the same way until a brand-new session is started.

## What the plugin does

It listens on the public `llm/stream` waterfall and, only for a route that declares `toolUpdate: 'in-history'`, removes every `tool-removal` block whose tool name:

- is not part of the tool-history baseline (the request declared it later with `deferLoading`, so the adapter leaves it out of the top-level `tools`), and
- is not among the currently active `options.tools` (the tool really is gone).

A developer message emptied by the removal is dropped with it. Everything else — `text` blocks, `tool-addition` blocks, removal blocks for baseline tools, and every request on a route with no mode or `'addition-only'` — is passed through untouched. A request with nothing to drop takes the identity path: the same object reaches the adapter.

Because the filter runs on every request, it **repairs already-poisoned sessions** as well as preventing new ones: no rollback is needed to continue a session that hit the 400.

## What it does not do

- It does not modify the session log. The durable history keeps the change messages, so the filter runs again on each request.
- It does not change `projectToolUpdates` or the pi-ai adapter (core fixes); the plugin lives entirely on the supported `llm/stream` extension surface.
- It does not touch routes whose `resolveModelInfo` reports no `toolUpdate` or `'addition-only'`, and fails open (sends unchanged) when the route question cannot be answered.

## Install

```sh
dsh plugin --profile <profile> add github:argszero/dsh-tool-reference-guard#v0.1.0
```

No configuration is required. To tune it, add a profile layer:

```yaml
- set:
    - id: tool-reference-guard
      config:
        observeOnly: false   # true = report what would be dropped, send unchanged
        warnLimit: 5         # bounded diagnostics; 0 silences them
```

`warnLimit` caps the warnings over the life of the mount so a long session with a poisoned history reports it a bounded number of times.

## How it is built

`pnpm run build` (or `npm run build` here) runs `tsc` over `src/` into `lib/`. The shipped entry imports nothing at runtime: both harness imports are `import type` and erased by `tsc`, so the package adds no runtime dependency to a profile.

Tests: `npm test` (runs `tsc` first, then `node --test test/*.spec.mjs`). The wiring tests use a real Cordis context, a real `llm/stream` waterfall and the real `dsh-llm` runtime with a stub adapter whose `resolveModel` reports the route's `toolUpdate`.
