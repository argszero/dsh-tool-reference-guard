/**
 * Wiring tests against a real Cordis context, a real `llm/stream` waterfall and
 * a real `dsh-llm` runtime with a stub adapter.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as plugin from '../lib/index.js'

const SCRIPT = [{ type: 'text-delta', index: 0, text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }]

class RecordingAdapter extends LlmAdapter {
  seen = []
  constructor(toolUpdate) { super(); this.toolUpdate = toolUpdate }
  resolveModel(provider, model) {
    if (this.toolUpdate === 'throw') return Promise.reject(new Error('catalog unavailable'))
    return Promise.resolve({
      provider, id: model, name: model,
      ...this.toolUpdate === undefined || this.toolUpdate === 'none' ? {} : { toolUpdate: this.toolUpdate },
    })
  }
  async * stream(options) { this.seen.push(options); yield * SCRIPT }
}

async function mount(config = {}, toolUpdate = 'in-history') {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const warnings = []
  ctx.logger.exporter({
    levels: { default: 3 },
    export: (message) => { if (message.type === 'warn') warnings.push(message.args.map(String).join(' ')) },
  })
  const observed = []
  ctx.on('llm/stream', (options, next) => { observed.push(options); return next() })
  await ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply, Config: plugin.Config }, config)
  const adapter = new RecordingAdapter(toolUpdate)
  ctx.llm.registerAdapter(['probe'], adapter)
  return { ctx, adapter, observed, warnings }
}

const collect = async (stream) => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const read = { name: 'read', description: 'Read', parameters: { type: 'object' } }
const browserBack = { name: 'browser_back', description: 'Back', parameters: { type: 'object' } }
const add = { role: 'developer', id: 'm-add', content: [{ type: 'tool-addition', toolName: 'browser_back' }] }
const rem = { role: 'developer', id: 'm-rem', content: [{ type: 'tool-removal', toolName: 'browser_back' }] }
const toolHistory = { tools: [read], updates: [{ messageId: 'm-add', additions: [browserBack] }, { messageId: 'm-rem', additions: [] }] }
const request = () => ({ provider: 'probe', model: 'm', messages: [user('hi'), add, user('next'), rem, user('after')], tools: [read], toolHistory })

test('the dangling removal block never reaches an in-history adapter', async () => {
  const { ctx, adapter, observed, warnings } = await mount()
  const req = request()
  await collect(ctx.llm.stream(req))

  assert.equal(adapter.seen.length, 1, 'exactly one adapter call — the re-dispatch terminated')
  const dispatched = adapter.seen[0]
  assert.equal(dispatched.messages.length, 4, 'the projection skipped the emptied shell and kept the addition')
  assert.equal(dispatched.messages[1], add, 'the tool-addition message is untouched')
  assert.ok(!dispatched.messages.some((m) => m.role === 'developer' && m.content.some((b) => b.type === 'tool-removal')), 'no dangling tool_removal reaches the adapter')
  assert.equal(req.messages.length, 5, 'the request the loop assembled is untouched')
  assert.equal(observed.length, 1, 'every other listener sees one dispatch, not two')
  assert.notEqual(observed[0], req, 'the filtered request is a new object')
  assert.equal(observed[0].messages.length, 5, 'the guard keeps the emptied shell so the projection stays complete')
  assert.deepEqual(observed[0].messages[3].content, [])
  assert.ok(dispatched.tools.some((tool) => tool.name === 'browser_back' && tool.deferLoading === true), 'the projection still declares the deferred tool and activates it through the addition')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /tool-reference-guard: 1 tool-removal block \(browser_back\) dropped; 1 developer message\(s\) emptied/)
})

test('a deep-frozen loop-built request is filtered without mutating it', async () => {
  const { ctx, adapter } = await mount()
  const messages = [user('hi'), add, user('next'), rem, user('after')]
  for (const message of messages) Object.freeze(message.content), Object.freeze(message)
  Object.freeze(messages)
  const req = Object.freeze({ ...request(), messages })
  await collect(ctx.llm.stream(req))

  assert.equal(adapter.seen.length, 1)
  assert.equal(adapter.seen[0].messages.length, 4)
  assert.equal(messages.length, 5)
  assert.equal(adapter.seen[0].messages[1], add)
  assert.equal(rem.content.length, 1, 'the frozen original still carries its removal block')
})

test('an addition-only route is dispatched as the identical object', async () => {
  const { ctx, observed } = await mount({}, 'addition-only')
  const req = request()
  await collect(ctx.llm.stream(req))
  assert.equal(observed[0], req, 'no mode match, no copy made — the guard passed the request through')
})

test('a route declaring no toolUpdate mode is dispatched as the identical object', async () => {
  const { ctx, observed } = await mount({}, 'none')
  const req = request()
  await collect(ctx.llm.stream(req))
  assert.equal(observed[0], req)
})

test('an unanswerable route question fails open and sends unchanged', async () => {
  const { ctx, observed } = await mount({}, 'throw')
  const req = request()
  await collect(ctx.llm.stream(req))
  assert.equal(observed[0], req)
})

test('a request with no later-added tool takes the identity path', async () => {
  const { ctx, observed, warnings } = await mount()
  const req = { provider: 'probe', model: 'm', messages: [user('hi'), rem], tools: [read], toolHistory: { tools: [read], updates: [] } }
  await collect(ctx.llm.stream(req))
  assert.equal(observed[0], req)
  assert.deepEqual(warnings, [])
})

test('observeOnly reports the finding without changing what is sent', async () => {
  const { ctx, adapter, observed, warnings } = await mount({ observeOnly: true })
  const req = request()
  await collect(ctx.llm.stream(req))
  assert.equal(observed[0], req)
  assert.equal(adapter.seen[0].messages.length, 5, 'the removal block still reaches the adapter')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /observeOnly, request left unchanged/)
})

test('a bounded warnLimit stops the log from growing per request', async () => {
  const { ctx, warnings } = await mount({ warnLimit: 1 })
  for (let round = 0; round < 3; round += 1) await collect(ctx.llm.stream(request()))
  assert.equal(warnings.length, 1)
})

test('warnLimit 0 silences diagnostics while still filtering', async () => {
  const { ctx, adapter, warnings } = await mount({ warnLimit: 0 })
  await collect(ctx.llm.stream(request()))
  assert.equal(adapter.seen[0].messages.length, 4)
  assert.ok(!adapter.seen[0].messages.some((m) => m.role === 'developer' && m.content.some((b) => b.type === 'tool-removal')))
  assert.deepEqual(warnings, [])
})

test('a bad mount config is rejected at load time, naming the key', async () => {
  await assert.rejects(async () => { await mount({ nope: true }) }, /unknown config key "nope"/)
})
