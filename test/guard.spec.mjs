import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deferredToolNames, guardMessages, describeOutcome, resolveConfig, Config } from '../lib/index.js'

const read = { name: 'read', description: 'Read a file', parameters: { type: 'object' } }
const browserBack = { name: 'browser_back', description: 'Go back', parameters: { type: 'object' } }
const imageGenerate = { name: 'image_generate', description: 'Generate an image', parameters: { type: 'object' } }

const dev = (id, content) => ({ role: 'developer', id, content })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

const history = {
  tools: [read],
  updates: [
    { messageId: 'm-add', additions: [browserBack, imageGenerate] },
    { messageId: 'm-rem', additions: [] },
  ],
}

test('deferred names are the later additions that were not in the baseline', () => {
  assert.deepEqual([...deferredToolNames(history)].sort(), ['browser_back', 'image_generate'])
  assert.equal(deferredToolNames(undefined).size, 0)
  assert.equal(deferredToolNames({ tools: [read], updates: [] }).size, 0)
})

test('a deferred tool that was added then removed keeps no dangling removal block', () => {
  const add = dev('m-add', [{ type: 'tool-addition', toolName: 'browser_back' }, { type: 'tool-addition', toolName: 'image_generate' }])
  const rem = dev('m-rem', [{ type: 'tool-removal', toolName: 'browser_back' }])
  const messages = [user('hi'), add, user('next'), rem, user('after')]
  const saved = JSON.stringify(messages)

  const outcome = guardMessages(messages, history, [read])
  assert.ok(outcome, 'something was dropped')
  assert.deepEqual(outcome.droppedRemovals, ['browser_back'])
  assert.equal(outcome.emptiedMessages, 1, 'the emptied developer message stays as an empty shell')
  assert.deepEqual(outcome.messages.map((m) => m.id ?? m.role), ['user', 'm-add', 'user', 'm-rem', 'user'])
  assert.deepEqual(outcome.messages[3].content, [], 'the shell carries no block; the projection skips it')
  assert.equal(rem.content.length, 1, 'the original message object is untouched')
  assert.equal(outcome.messages[1], add, 'the tool-addition message is untouched')
  assert.equal(JSON.stringify(messages), saved, 'the passed messages are not mutated')
})

test('a removal of a baseline tool is kept — its declaration is in the top-level tools list', () => {
  const rem = dev('m-rem', [{ type: 'tool-removal', toolName: 'read' }])
  const messages = [user('hi'), rem]
  assert.equal(guardMessages(messages, { tools: [read], updates: [{ messageId: 'm-rem', additions: [] }] }, []), undefined)
})

test('a deferred tool still active keeps its removal block (history says removed then re-added)', () => {
  const rem = dev('m-rem', [{ type: 'tool-removal', toolName: 'browser_back' }])
  const messages = [user('hi'), rem]
  assert.equal(guardMessages(messages, history, [read, browserBack]), undefined)
})

test('a developer message keeps its text and unrelated blocks when one removal is dropped', () => {
  const mixed = dev('m-rem', [
    { type: 'text', text: 'keep this guidance' },
    { type: 'tool-removal', toolName: 'browser_back' },
    { type: 'tool-removal', toolName: 'read' },
  ])
  const outcome = guardMessages([user('hi'), mixed], history, [read])
  assert.ok(outcome)
  assert.equal(outcome.emptiedMessages, 0, 'the message survives with its text and the baseline removal')
  assert.deepEqual(outcome.messages[1].content, [
    { type: 'text', text: 'keep this guidance' },
    { type: 'tool-removal', toolName: 'read' },
  ])
})

test('a developer message outside the current tool history is left alone', () => {
  const old = dev('m-old', [{ type: 'tool-removal', toolName: 'browser_back' }])
  assert.equal(guardMessages([user('hi'), old], history, [read]), undefined)
})

test('nothing deferred or no history passes through by identity', () => {
  const messages = [user('hi'), dev('m-rem', [{ type: 'tool-removal', toolName: 'browser_back' }])]
  assert.equal(guardMessages(messages, undefined, [read]), undefined)
  assert.equal(guardMessages(messages, { tools: [read], updates: [] }, [read]), undefined)
  assert.equal(guardMessages([], history, [read]), undefined)
})

test('the report line names the dropped tool and any dropped message', () => {
  assert.match(describeOutcome({ messages: [], droppedRemovals: ['browser_back'], emptiedMessages: 1 }), /1 tool-removal block \(browser_back\) dropped; 1 developer message\(s\) emptied/)
  assert.match(describeOutcome({ messages: [], droppedRemovals: ['a', 'b'], emptiedMessages: 0 }), /2 tool-removal blocks \(a, b\) dropped$/)
})

test('config defaults fill and unknown keys are refused at load time', () => {
  assert.deepEqual(resolveConfig(), { observeOnly: false, warnLimit: 5 })
  const ok = Config['~standard'].validate({ observeOnly: true })
  assert.ok('value' in ok)
  const bad = Config['~standard'].validate({ nope: true })
  assert.ok('issues' in bad)
  assert.match(bad.issues[0].message, /unknown config key "nope"/)
  const wrong = Config['~standard'].validate({ warnLimit: -1 })
  assert.ok('issues' in wrong)
})
