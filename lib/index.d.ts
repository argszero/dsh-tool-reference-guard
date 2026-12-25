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
import type { Context } from '@deepseek-ai/cordis';
import type { ToolHistory } from '@deepseek-ai/dsh-llm';
/** Plugin settings supplied by the mount row. */
export interface Config {
    /** Report what would be dropped and send the request unchanged. */
    observeOnly?: boolean;
    /** Upper bound on emitted diagnostics; 0 silences them. */
    warnLimit?: number;
}
/** Settings after defaults are filled. */
export interface ResolvedConfig {
    readonly observeOnly: boolean;
    readonly warnLimit: number;
}
/** One content block, read structurally. */
export interface FilterableBlock {
    readonly type?: string;
    readonly toolName?: string;
}
/** One request message, read structurally. */
export interface FilterableMessage {
    readonly role?: string;
    readonly id?: string;
    readonly content?: readonly FilterableBlock[];
}
/** One filter pass's account of what it removed. */
export interface GuardOutcome<T extends FilterableMessage = FilterableMessage> {
    /** Messages kept after the drop. */
    readonly messages: T[];
    /** Tool names whose removal blocks were dropped, in encounter order. */
    readonly droppedRemovals: string[];
    /** How many developer messages were emptied (each kept as an empty shell). */
    readonly emptiedMessages: number;
}
/** The plugin name used by the mount patch. */
export declare const name = "tool-reference-guard";
/** This plugin dispatches through `ctx.llm.stream()` and injects its service. */
export declare const inject: string[];
/** Fill every default so the filter can be driven without Cordis. */
export declare function resolveConfig(config?: Config): ResolvedConfig;
/**
 * Validate a mount row.
 *
 * A hand-written Standard Schema value rather than a schema library: the shipped
 * entry then has no runtime dependency at all. An unknown key or a wrong type
 * is a load-time failure with the offending key named, never a silent default.
 */
declare function validate(value: unknown): {
    value: ResolvedConfig;
} | {
    issues: {
        message: string;
    }[];
};
/** Plugin settings, validated by the loader through `Config['~standard']`. */
export declare const Config: {
    '~standard': {
        version: 1;
        vendor: string;
        validate: typeof validate;
    };
};
/**
 * Names the projection declares with `deferLoading`: the tools added after the
 * tool-history baseline, which the adapter therefore leaves out of the
 * top-level `tools` list it sends.
 *
 * @param history - the request's folded tool history, if any.
 * @returns the deferred names; empty when there is no history or no later addition.
 */
export declare function deferredToolNames(history: ToolHistory | undefined): Set<string>;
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
export declare function guardMessages<T extends FilterableMessage>(messages: readonly T[], history: ToolHistory | undefined, activeTools: readonly {
    name: string;
}[] | undefined): GuardOutcome<T> | undefined;
/** Render one outcome as a single bounded line. */
export declare function describeOutcome(outcome: GuardOutcome): string;
/**
 * Register the guard on the `llm/stream` waterfall.
 *
 * @param ctx - Cordis context carrying the `llm` service.
 * @param config - mount configuration.
 */
export declare function apply(ctx: Context, config?: Config): void;
export {};
