/**
 * Tool reference guard — keep an Anthropic in-history request valid after a
 * tool was added and then removed in the same session.
 *
 * ## The gap this closes (dsh discussion #16500)
 *
 * The agent loop records a tool change as a `developer/message` carrying
 * `tool-addition` and `tool-removal` blocks (`packages/core/agent-loop/src/agent.ts`
 * `buildRequest`). `projectToolUpdates` (`packages/llm/llm/src/content.ts`)
 * turns the folded `ToolHistory` into the route's declarations: tools that were
 * already present at the baseline stay immediate, tools added later become
 * `{ ...tool, deferLoading: true }`. On an `'in-history'` route the projection
 * keeps a `tool-removal` block for such a later-added tool once it has been
 * activated and then removed.
 *
 * The pi-ai adapter drops every `deferLoading` declaration from the top-level
 * `tools` list (`packages/llm/llm-pi-ai/src/context.ts` `toolsOf`), while the
 * translated Anthropic `tool_removal` block names the tool through
 * `tool_reference` (its `tool_addition` sibling carries an inline
 * `tool_definition`, so only the removal dangles). Anthropic then answers
 * HTTP 400 `invalid_request_error` with `tool_reference_unresolved` for the
 * removed tool, and every later request of that session fails the same way.
 *
 * ## What this plugin does
 *
 * It listens on the public `llm/stream` waterfall and, for a route that
 * declares `toolUpdate: 'in-history'`, removes from the request every
 * `tool-removal` block whose tool name:
 *
 * - is not part of the tool-history baseline — the request declared it later
 *   with `deferLoading`, so the adapter drops it from the top-level list; and
 * - is not among the currently active `options.tools` — the tool really is
 *   gone, which is why a removal block exists for it.
 *
 * A developer message emptied that way stays in the request as an empty shell
 * (the projection needs every update message id present; see `guardMessages`).
 * Everything else —
 * text blocks, `tool-addition` blocks, removal blocks for baseline tools, and
 * requests whose route declares no mode or `'addition-only'` — is passed
 * through untouched. A request with nothing to drop takes the identity path:
 * the same object reaches the adapter.
 *
 * ## Why a re-dispatch, not an in-place edit
 *
 * `llm/stream`'s last argument is the innermost `next`, and a loop-built
 * request is deep-frozen. The filtered request is therefore dispatched as a
 * **new** object through `ctx.llm.stream()`, and registered in a `WeakSet`
 * before it is sent so the listener recognises its own re-dispatch and
 * terminates. The listener registers with `prepend: true` so every other
 * `llm/stream` listener sees exactly one dispatch per request.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk, ToolHistory } from '@deepseek-ai/dsh-llm'

/** Plugin settings supplied by the mount row. */
export interface Config {
  /** Report what would be dropped and send the request unchanged. */
  observeOnly?: boolean
  /** Upper bound on emitted diagnostics; 0 silences them. */
  warnLimit?: number
}

/** Settings after defaults are filled. */
export interface ResolvedConfig {
  readonly observeOnly: boolean
  readonly warnLimit: number
}

/** One content block, read structurally. */
export interface FilterableBlock {
  readonly type?: string
  readonly toolName?: string
}

/** One request message, read structurally. */
export interface FilterableMessage {
  readonly role?: string
  readonly id?: string
  readonly content?: readonly FilterableBlock[]
}

/** One filter pass's account of what it removed. */
export interface GuardOutcome<T extends FilterableMessage = FilterableMessage> {
  /** Messages kept after the drop. */
  readonly messages: T[]
  /** Tool names whose removal blocks were dropped, in encounter order. */
  readonly droppedRemovals: string[]
  /** How many developer messages were emptied (each kept as an empty shell). */
  readonly emptiedMessages: number
}

/** The plugin name used by the mount patch. */
export const name = 'tool-reference-guard'

/** This plugin dispatches through `ctx.llm.stream()` and injects its service. */
export const inject = ['llm']

/** Fill every default so the filter can be driven without Cordis. */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  return {
    observeOnly: config.observeOnly ?? false,
    warnLimit: config.warnLimit ?? 5,
  }
}

/**
 * Validate a mount row.
 *
 * A hand-written Standard Schema value rather than a schema library: the shipped
 * entry then has no runtime dependency at all. An unknown key or a wrong type
 * is a load-time failure with the offending key named, never a silent default.
 */
function validate(value: unknown): { value: ResolvedConfig } | { issues: { message: string }[] } {
  if (value === undefined || value === null) return { value: resolveConfig() }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { issues: [{ message: 'tool-reference-guard config must be an object' }] }
  }
  const row = value as Record<string, unknown>
  const known = new Set(['observeOnly', 'warnLimit'])
  const issues: { message: string }[] = []
  for (const key of Object.keys(row)) {
    if (!known.has(key)) issues.push({ message: `tool-reference-guard: unknown config key "${key}"` })
  }
  const observeOnly = row['observeOnly']
  if (observeOnly !== undefined && typeof observeOnly !== 'boolean') {
    issues.push({ message: 'tool-reference-guard: "observeOnly" must be a boolean' })
  }
  const warnLimit = row['warnLimit']
  if (warnLimit !== undefined && (typeof warnLimit !== 'number' || !Number.isInteger(warnLimit) || warnLimit < 0)) {
    issues.push({ message: 'tool-reference-guard: "warnLimit" must be a non-negative integer' })
  }
  if (issues.length > 0) return { issues }
  return { value: resolveConfig(row as Config) }
}

/** Plugin settings, validated by the loader through `Config['~standard']`. */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-tool-reference-guard',
    validate,
  },
}

/**
 * Names the projection declares with `deferLoading`: the tools added after the
 * tool-history baseline, which the adapter therefore leaves out of the
 * top-level `tools` list it sends.
 *
 * @param history - the request's folded tool history, if any.
 * @returns the deferred names; empty when there is no history or no later addition.
 */
export function deferredToolNames(history: ToolHistory | undefined): Set<string> {
  const deferred = new Set<string>()
  if (history === undefined || !Array.isArray(history.tools) || !Array.isArray(history.updates)) return deferred
  const baseline = new Set(history.tools.map(tool => tool.name))
  for (const update of history.updates) {
    for (const tool of update.additions) {
      if (!baseline.has(tool.name)) deferred.add(tool.name)
    }
  }
  return deferred
}

/**
 * Remove every `tool-removal` block that names a deferred tool which is no
 * longer active, from the developer messages of the current tool history.
 *
 * @param messages - the request's messages, read structurally.
 * @param history - the request's folded tool history.
 * @param activeTools - the request's current tool declarations (`options.tools`).
 * @returns `undefined` when nothing matched, so the caller keeps the original
 *   request identity; otherwise the kept messages plus what was dropped.
 */
export function guardMessages<T extends FilterableMessage>(
  messages: readonly T[],
  history: ToolHistory | undefined,
  activeTools: readonly { name: string }[] | undefined,
): GuardOutcome<T> | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const deferred = deferredToolNames(history)
  if (deferred.size === 0) return undefined
  const active = new Set((activeTools ?? []).map(tool => tool.name))
  const updateIds = new Set(history!.updates.map(update => update.messageId as unknown as string))
  const droppedRemovals: string[] = []
  let emptiedMessages = 0
  const kept: T[] = []
  for (const message of messages) {
    if (message.role !== 'developer' || typeof message.id !== 'string' || !updateIds.has(message.id)
      || !Array.isArray(message.content)) {
      kept.push(message)
      continue
    }
    const content: FilterableBlock[] = []
    let changed = false
    for (const block of message.content) {
      if (block !== null && typeof block === 'object' && block.type === 'tool-removal'
        && typeof block.toolName === 'string' && deferred.has(block.toolName) && !active.has(block.toolName)) {
        changed = true
        droppedRemovals.push(block.toolName)
        continue
      }
      content.push(block)
    }
    if (!changed) {
      kept.push(message)
      continue
    }
    if (content.length === 0) {
      // Keep the message as an empty shell: `projectToolUpdates` requires every
      // tool-history update message id to be present in the request, and would
      // otherwise treat the omission as an auxiliary prefix and drop every
      // developer message, including the tool-addition blocks.
      emptiedMessages += 1
      kept.push({ ...message, content: [] })
      continue
    }
    kept.push({ ...message, content })
  }
  if (droppedRemovals.length === 0) return undefined
  return { messages: kept, droppedRemovals, emptiedMessages }
}

/** Render one outcome as a single bounded line. */
export function describeOutcome(outcome: GuardOutcome): string {
  const blocks = outcome.droppedRemovals.length === 1 ? 'block' : 'blocks'
  const names = outcome.droppedRemovals.join(', ')
  return outcome.emptiedMessages > 0
    ? `${outcome.droppedRemovals.length} tool-removal ${blocks} (${names}) dropped; ${outcome.emptiedMessages} developer message(s) emptied`
    : `${outcome.droppedRemovals.length} tool-removal ${blocks} (${names}) dropped`
}

/**
 * Ask the adapter which tool-update mode this exact route declares.
 *
 * @returns the route's `toolUpdate`, or `undefined` when the route declares
 * none or the question cannot be answered (fail open).
 */
async function routeToolUpdate(ctx: Context, options: GenerateOptions): Promise<string | undefined> {
  try {
    const info = await ctx.llm.resolveModelInfo(options.provider, options.model, options.signal)
    return info.toolUpdate
  } catch {
    return undefined
  }
}

/**
 * Register the guard on the `llm/stream` waterfall.
 *
 * @param ctx - Cordis context carrying the `llm` service.
 * @param config - mount configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  // Requests this plugin dispatched itself. Membership is what stops the guard
  // from re-entering: the filtered request is registered before it is sent, so
  // the listener recognises it on the way back through the waterfall.
  const dispatched = new WeakSet<object>()
  let warned = 0

  const report = (line: string): void => {
    if (resolved.warnLimit <= 0 || warned >= resolved.warnLimit) return
    warned += 1
    ctx.logger.warn(`tool-reference-guard: ${line}`)
  }

  ctx.on('llm/stream', (
    options: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> => {
    if (dispatched.has(options)) return next()
    // A request with no later-added tool has nothing this guard could drop.
    if (deferredToolNames(options.toolHistory).size === 0) return next()

    return (async function* () {
      const mode = await routeToolUpdate(ctx, options)
      if (mode !== 'in-history') {
        yield* next()
        return
      }
      const outcome = guardMessages(
        options.messages as unknown as readonly FilterableMessage[],
        options.toolHistory,
        options.tools,
      )
      if (outcome === undefined) {
        yield* next()
        return
      }
      if (resolved.observeOnly) {
        report(`${outcome.droppedRemovals.length} tool-removal block(s) would be dropped — observeOnly, request left unchanged`)
        yield* next()
        return
      }
      report(describeOutcome(outcome))
      const replacement: GenerateOptions = {
        ...options,
        messages: outcome.messages as unknown as GenerateOptions['messages'],
      }
      dispatched.add(replacement)
      yield* ctx.llm.stream(replacement)
    })()
  }, { prepend: true })
}
