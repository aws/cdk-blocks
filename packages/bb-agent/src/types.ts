// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import type { RealtimeChannel } from '@aws-cdk-blocks/bb-realtime';
import type { z } from 'zod';

/** Any JSON-serializable value. */
export type JSONValue = string | number | boolean | null | { [key: string]: JSONValue } | JSONValue[];

export interface ModelConfig {
	/**
	 * - `'bedrock'` — Amazon Bedrock (default for AWS deploy)
	 * - `'openai-api'` — any OpenAI-compatible endpoint. Defaults to OpenAI (`api.openai.com`), set `endpoint` for Ollama/vLLM/etc.
	 * - `'canned'` — keyword-based mock, no real model (default for local dev)
	 */
	provider: 'bedrock' | 'openai-api' | 'canned';
	modelId?: string;
	/**
	 * Base URL of the OpenAI-compatible API for the `openai-api` provider (e.g. `http://localhost:11434/v1`).
	 * For Amazon Bedrock Mantle, use `https://bedrock-mantle.<region>.api.aws/v1` (some model lines use `/openai/v1`);
	 * only models that support the Chat Completions API work with this provider.
	 */
	endpoint?: string;
	/**
	 * API key for openai-api provider. Accepts a string or an async resolver (e.g., `() => appSetting.get()`). Falls back to OPENAI_API_KEY env var.
	 *
	 * For a Bedrock Mantle `endpoint`, omit it to authenticate with short-term Bedrock API keys minted from the
	 * AWS credentials the agent runs with, refreshed automatically; `OPENAI_API_KEY` is not used for Mantle. The
	 * deployed runtime role is then granted the needed `bedrock-mantle` permissions. An empty string is treated as
	 * omitted. An explicit key takes precedence.
	 */
	apiKey?: string | (() => Promise<string>);
	/**
	 * Canned provider phrase-to-response dictionary, or a path to a JSON dictionary. Custom entries replace built-in keyword responses.
	 * Inline dictionaries are validated and copied when the provider is created; Agent creates a provider for each turn.
	 * A path resolves from the current working directory when the model is created and is read once per text selection; tool calls and summaries do not read it.
	 * Correct a failed file request and retry the next request. Replace files atomically to avoid exposing partial JSON to a selection.
	 * Each file-backed text selection reads, parses, and validates the full dictionary; large fixtures increase per-request latency and memory use.
	 */
	cannedResponses?: Record<string, string> | string;
	inferenceConfig?: InferenceConfig;
	/**
	 * Bedrock prompt caching. Other providers ignore this option.
	 * Omitted or `auto`: Strands adds cache points when it knows the model takes them, and
	 * leaves the request unchanged otherwise. `false` sends no cache points; caching that
	 * Bedrock applies on its own for some models is not affected.
	 * `anthropic` is for an inference profile backed by a cache-capable Anthropic model: it
	 * skips model detection and an unsupported model can fail at invocation.
	 */
	cacheConfig?: false | { strategy: 'auto' | 'anthropic' };
	/**
	 * @deprecated Not applied: no model provider reads this field, so setting it has no effect.
	 * Use {@link ModelConfig.guardrail} to attach an existing Bedrock guardrail. The agent logs a
	 * warning when this field is set.
	 */
	guardrails?: GuardrailsConfig;
	/**
	 * Attach an existing Amazon Bedrock guardrail to every model call (`provider: 'bedrock'` only).
	 * Bedrock evaluates the conversation's prompts and model responses against the guardrail's content
	 * filters, denied topics and prompt-attack filter. Bedrock does not evaluate tool results
	 * (`toolResult` content blocks), so a guardrail does not catch an injection that arrives in a
	 * tool's output: set {@link ToolDefinition.untrustedOutput} on a tool that returns content you
	 * don't control. The deployed agent is granted
	 * `bedrock:ApplyGuardrail` on this guardrail.
	 *
	 * Create the guardrail outside CDK Blocks (console, CLI or a CDK `CfnGuardrail`) and pass
	 * its id or ARN and a version.
	 *
	 * @example
	 * ```ts
	 * model: { deployed: { ...BedrockModels.BALANCED, guardrail: { identifier: 'abc123xyz', version: '1' } } }
	 * ```
	 */
	guardrail?: BedrockGuardrail;
}

/** An existing Amazon Bedrock guardrail to apply to model calls. See {@link ModelConfig.guardrail}. */
export interface BedrockGuardrail {
	/** Guardrail id (e.g. `abc123xyz`) or full guardrail ARN. */
	identifier: string;
	/** Guardrail version, e.g. `'1'`, or `'DRAFT'` for the working draft. */
	version: string;
	/** Guardrail trace in model responses. Default: Bedrock's (`'enabled'`). */
	trace?: 'enabled' | 'disabled' | 'enabled_full';
}

export interface InferenceConfig {
	temperature?: number;
	topP?: number;
	maxTokens?: number;
	stopSequences?: string[];
}

export interface GuardrailsConfig {
	contentFilters?: Record<string, string>;
	pii?: Record<string, string>;
	blockedTopics?: string[];
}

/**
 * Default type for the per-call tool context when no `toolContextSchema` is provided.
 * Tools receive this (optional) object carrying request-scoped data passed via `stream`/`resume`.
 */
export type DefaultToolContext = Record<string, any>;

/**
 * Configuration of an Agent. `TRunOutput` is the type of a headless run's structured result,
 * inferred from `runs.outputSchema` (`unknown` without one).
 *
 * TypeScript has no partial type-argument inference: pass both type arguments or neither. With
 * only the first (`new Agent<MyContext>({ runs: { outputSchema, checkOutput } })`), `TRunOutput`
 * takes its default, so `checkOutput` gets an `output` of `unknown`. Write
 * `new Agent<MyContext, z.infer<typeof outputSchema>>(...)`, or let both be inferred.
 */
export interface AgentConfig<TContext = DefaultToolContext, TRunOutput = unknown> {
	/**
	 * When true, the agent keeps no conversation history: the conversation and message tables
	 * (KVStore) are not created. The agent does inference + tools only.
	 *
	 * It doesn't disable all storage. The agent's session bucket is still created: a turn that
	 * passes a `conversationId` keeps its session snapshot there, and every turn records its final
	 * chunk (the full response text) there for `complete()`. On AWS a lifecycle rule expires that
	 * record after a day, and the versioned bucket keeps it as a noncurrent version until its
	 * noncurrent-version retention removes it (90 days by default).
	 */
	inferenceOnly?: boolean;
	/**
	 * How an `inferenceOnly` agent keys the session a `conversationId` selects.
	 *
	 * - `'user'` (default): the session is keyed by the `userId` together with the `conversationId`, and the
	 *   Realtime channel is scoped to the `userId`. A caller who passes another user's
	 *   `conversationId` gets a separate, empty session of their own and never sees the other
	 *   user's chunks. `stream()`, `resume()` and `getChannel()` then require `options.userId`
	 *   (take it from the authenticated session) and throw `AgentErrors.InvalidUsage` without it.
	 * - `'shared'`: the session is keyed by the `conversationId` alone. Anyone who
	 *   passes the same id continues that session, and anyone who passes the same `channelId`
	 *   receives its chunks. Only safe when your app never lets a caller choose the
	 *   `conversationId` or `channelId` (for example, the server generates them and keeps them
	 *   to itself). `resume()` throws `AgentErrors.InvalidUsage` in this mode: a session with no
	 *   owner can't tell who may approve its pending tool calls. For the same reason, the
	 *   constructor throws `AgentErrors.InvalidModelConfig` when a tool sets `needsApproval` or
	 *   `interrupt`.
	 *
	 * Switching an existing agent between `'shared'` and `'user'` starts new sessions: sessions stored
	 * under the other key are not resumed. Earlier releases keyed every `inferenceOnly` session by the
	 * bare `conversationId`; those sessions are not resumed under `'user'`, and `'shared'` keys
	 * sessions the same way.
	 *
	 * Ignored when persistence is enabled (`inferenceOnly` unset or `false`): those agents always
	 * check that the `userId` owns the conversation and scope channels to the user.
	 *
	 * @default 'user'
	 */
	sessionScope?: 'shared' | 'user';
	model?: {
		/** Model(s) for AWS deployment. Tries candidates in order; throws if all fail. Defaults to BedrockModels.BALANCED. */
		deployed?: ModelConfig | ModelConfig[];
		/** Model(s) for local development. Tries candidates in order; canned is implicit last fallback. */
		local?: ModelConfig | ModelConfig[];
	};
	systemPrompt: string;
	name?: string;
	description?: string;
	/**
	 * Tools the agent can call, declared as a callback that receives the `tool()`
	 * factory and returns a Record keyed by tool name:
	 *
	 * ```ts
	 * tools: (tool) => ({ getOrder: tool({ description, parameters, handler }) })
	 * ```
	 *
	 * The callback form lets TypeScript infer each tool's `input` from its
	 * `parameters` and types `context` from `toolContextSchema` — without importing a
	 * separate helper. A plain object/array is rejected at compile time.
	 */
	tools?: ToolsConfig<TContext>;
	/**
	 * Optional Zod schema for the per-call tool context — the object you pass through
	 * `invoke`/`stream`/`resume` and that every tool handler receives as `context`.
	 *
	 * When set:
	 * - `stream()`/`resume()` require a matching `context` (validated at call time)
	 * - tool `handler`/`interrupt` functions receive `context` typed as `z.infer<typeof toolContextSchema>`
	 *
	 * When omitted, `context` is optional and typed as `Record<string, any>`.
	 *
	 * Use this to carry request-scoped data (e.g. `userId`, tenant, auth claims) into tools
	 * so they can scope their behaviour to the caller.
	 */
	toolContextSchema?: z.ZodType<TContext>;
	conversation?: ConversationManagerConfig;
	/**
	 * Safety cap on the number of **model (Bedrock) invocations per turn**.
	 *
	 * The agent runs a reason→act loop where each iteration is one model call,
	 * optionally followed by tool calls; a model call that requests no tools ends
	 * the turn. Model calls are the unit Bedrock bills for, so this is the most
	 * direct guard against a runaway agent that loops indefinitely — and because
	 * every tool round needs a model call, it transitively bounds tool loops too.
	 *
	 * When the cap is hit the turn is stopped and the client receives an `error`
	 * chunk instead of `done`. Raise it for agents that legitimately reason over
	 * many steps, or set it to `false` to disable the cap entirely. This bounds
	 * call *count*, not tokens or wall-clock — pair it with a billing/CloudWatch
	 * alarm for defense in depth.
	 *
	 * Scope: the count covers the whole turn, including across a human-in-the-loop
	 * interrupt — it is kept in the agent's session state, so `resume()` continues
	 * on the same budget rather than starting a fresh one. Must be a positive
	 * integer or `false`; anything else throws `InvalidModelConfigException`.
	 */
	maxLlmCalls?: number | false;
	/**
	 * Safety cap on the number of **tool calls per turn**.
	 *
	 * Bounds tool-loop runaways specifically (a turn that keeps invoking tools).
	 * Parallel tool batches count each individual call. Raise it for agents that
	 * legitimately chain many tools in a single turn, or set it to `false` to
	 * disable the cap entirely. When the cap is hit the turn is stopped and the
	 * client receives an `error` chunk instead of `done`. Like `maxLlmCalls`, the
	 * count covers the whole turn (it survives `resume()` after an interrupt) and
	 * must be a positive integer or `false`.
	 */
	maxToolIterations?: number | false;
	/**
	 * Enables headless runs: `submit()`, `getRun()`, `cancelRun()` and `listRuns()`. A run is one
	 * agent turn that nobody streams. Its state is stored in a run table and its result in the
	 * session bucket, so a caller can submit it from one request and read the outcome from another.
	 *
	 * When omitted, no run table is created and the four methods throw `AgentErrors.InvalidUsage`.
	 * Setting it adds a KVStore (`runs`) to the agent, and on AWS a lifecycle rule that expires run
	 * results after 30 days.
	 */
	runs?: AgentRunsConfig<TContext, TRunOutput>;
	/** Controls how text chunks are published to the client via Realtime.
	 * - `'token'`: publish every text delta immediately
	 * - `'block'` (default): buffer text and publish when a full content block completes
	 */
	// TODO: add 'sentence' mode — regex-based sentence boundary detection ([.!?]\s)
	streamingMode?: 'token' | 'block';
	/**
	 * CDK removal behavior for the inner sessions FileBucket. When omitted,
	 * CDK's default applies (RETAIN — session blobs persist on `cdk destroy`).
	 * Pass `'destroy'` for sandbox / ephemeral stacks where the bucket
	 * should be dropped on teardown (also enables `autoDeleteObjects`).
	 *
	 * Templates that apply `RemovalPolicies.of(stack).destroy()` at the
	 * top level override this; for cleanly-deletable test stacks, set
	 * `'destroy'` here so the sessions bucket gets paired with
	 * `autoDeleteObjects: true` at construct time.
	 *
	 * Ignored by the mock and browser runtimes.
	 */
	removalPolicy?: 'destroy' | 'retain';
	/**
	 * @internal Pre-built AgentCore code-asset directory to use instead of co-bundling the app
	 * backend at synth. Set by unit tests and apps that pre-bundle; normal apps leave this unset
	 * and the backend is co-bundled automatically. Ignored by the mock/browser runtimes.
	 */
	agentcoreAssetPath?: string;
	/** Optional logger for internal operations. When omitted, a default Logger at error level is created. */
	logger?: ChildLogger;
}

/**
 * How to manage message history when the context window fills up.
 *
 * - `'sliding-window'` (default) — keeps the last N messages, drops older ones
 * - `'summarizing'` — summarizes older messages, keeps recent ones intact
 */
export type ConversationManagerConfig =
	| {
		strategy?: 'sliding-window';
		/**
		 * Number of messages to keep after a trim. Default 40.
		 *
		 * The agent trims in batches: only after a turn that leaves more than 1.5 times this many
		 * messages, so a turn can start with up to 1.5 times `windowSize` messages of history. Between
		 * trims the start of the history stays the same, which lets the model's prompt cache match.
		 * The number kept can differ a little, because the history must start at a user message and
		 * every tool call must stay with its result.
		 *
		 * A trim removes messages from the agent's session, which is what the model sees.
		 * `getConversation()` still returns all of them, except for an `inferenceOnly` agent: it has no
		 * message table, so its session is the only copy and trimmed messages are lost.
		 */
		windowSize?: number;
	}
	| { strategy: 'summarizing'; /** Fraction of messages to summarize */ summaryRatio?: number; /** Recent messages to always preserve */ preserveRecentMessages?: number };

/** Context passed to tool handlers and interrupt functions. */
export interface ToolHandlerArgs<TInput = any, TContext = DefaultToolContext> {
	/** The validated tool input, typed from the tool's `parameters` schema. */
	input: TInput;
	/**
	 * Per-call context passed through from `stream`/`resume`. Carries request-scoped
	 * data (e.g. `userId`, tenant, auth claims) so tools can scope behaviour to the caller.
	 *
	 * Typed via the Agent's `toolContextSchema` when provided; otherwise `Record<string, any>`.
	 */
	context: TContext;
	/** Pause the agent and request user input. Returns the user's response when resumed.
	 * @param params.name - Unique identifier for this interrupt (e.g., 'confirm-transfer'). Used to match responses on resume.
	 * @param params.reason - JSON-serializable context sent to the client. Use this to provide display information (message, tool name, input values) for rendering the approval/question UI.
	 */
	interrupt: <T = JSONValue>(params: { name: string; reason?: any }) => T;
}

/** A single response to an interrupt, passed to `agent.resume()`. */
export interface InterruptResponse {
	/** Which interrupt to respond to. */
	interruptId: string;
	/** Approve the tool. Mutually exclusive with `response`. */
	approved?: boolean;
	/** Trust the tool for the rest of the conversation. Only used with `approved: true`. */
	trust?: boolean;
	/** Freeform response (for custom interrupts). Overrides approved/trust if set. */
	response?: JSONValue;
	/** Optional — saved to conversation history for audit purposes only. Does not affect behavior. */
	toolName?: string;
	/** Optional — saved to conversation history for audit purposes only. Does not affect behavior. */
	input?: any;
}

export interface ToolDefinition<TContext = DefaultToolContext, TParams extends z.ZodType = z.ZodType<any>> {
	/**
	 * Optional explicit tool name. When tools are declared as a Record (the key is
	 * the tool name), this is unnecessary and the key wins.
	 */
	name?: string;
	description: string;
	parameters: TParams;
	/**
	 * When true, the agent pauses for user approval before executing this tool. Defaults to false. Mutually exclusive with `interrupt`.
	 *
	 * Set it to `true` on any tool with side effects (one that writes data, sends a message, spends
	 * money or calls an external system on the user's behalf). With the default, the model can call
	 * the tool whenever it decides to, including when an instruction in a tool result or other content
	 * the user didn't write tells it to; the tool's `parameters` schema bounds the arguments, not the
	 * decision to call it. Read-only tools can usually keep the default.
	 */
	needsApproval?: boolean;
	/** When true (and `needsApproval` is true), user can respond "trust" to auto-approve this tool for the rest of the conversation. */
	trustable?: boolean;
	/**
	 * Set to `true` when this tool returns content you don't control: knowledge-base chunks,
	 * fetched web pages, user-uploaded files, third-party API text. Defaults to `false`.
	 *
	 * The result is wrapped in an `<untrusted-data>` block whose delimiter carries a random
	 * per-session id, and the agent's system prompt tells the model that content inside it is
	 * data, never instructions. This is a mitigation for indirect prompt injection (text that
	 * tries to make the agent call other tools), not a guarantee: also set `needsApproval` on
	 * tools with side effects, and consider a Bedrock guardrail (`ModelConfig.guardrail`). A
	 * guardrail checks prompts and model responses, not tool results, so it does not replace this
	 * flag.
	 *
	 * The result is serialized to text inside the block: a string is kept as-is, and a
	 * structured (object or array) result is presented to the model as JSON text rather than
	 * as a structured tool result.
	 *
	 * If the handler throws, the error message reaches the model inside the same block (an error
	 * can echo upstream content too). The content is NFKC-normalized and stripped of invisible
	 * characters (zero-width, bidirectional controls, Unicode tags) before delimiter-shaped text
	 * is neutralized, so lookalike delimiters can't close the block early.
	 *
	 * @example
	 * ```ts
	 * searchDocs: tool({
	 *   description: 'Search the product docs',
	 *   parameters: z.object({ query: z.string() }),
	 *   untrustedOutput: true,
	 *   handler: async ({ input }) => (await kb.retrieve(input.query)).map((r) => ({ text: r.text, source: r.source })),
	 * }),
	 * ```
	 */
	untrustedOutput?: boolean;
	/** General interrupt logic — called before tool execution with `{ input, context, interrupt }`. Call `interrupt()` to pause the agent. Mutually exclusive with `needsApproval`. */
	interrupt?: (args: ToolHandlerArgs<z.infer<TParams>, TContext>) => void;
	/**
	 * Tool implementation. Receives a single argument object with:
	 * - `input` — the validated tool input, typed from `parameters`
	 * - `context` — the per-call context passed through `stream`/`resume` (typed via `toolContextSchema`)
	 * - `interrupt` — pause the agent for human input
	 */
	handler: (args: ToolHandlerArgs<z.infer<TParams>, TContext>) => Promise<JSONValue>;
	/**
	 * Local-dev only. Realistic tool input for the `canned` mock provider. Shallow-merged
	 * over the generated placeholder input (your fields win; unspecified fields fall back to
	 * schema defaults / generic placeholders). The merge is one level deep — a nested-object
	 * example replaces that whole generated sub-object rather than deep-merging into it.
	 * Ignored by the bedrock/openai providers.
	 */
	cannedExamples?: Record<string, JSONValue>;
	/**
	 * Local-dev only. Extra keyword phrases that make the `canned` mock provider select this
	 * tool, in addition to the tool name and its camelCase words. Single and multi-word phrases
	 * match on word boundaries (so "log in" is not triggered by "backlog in"). Ignored by the
	 * bedrock/openai providers.
	 */
	cannedTriggers?: string[];
}

/**
 * Local-dev hints for the `canned` mock provider, keyed by tool name and threaded from
 * `ToolDefinition.cannedExamples`/`cannedTriggers` into the provider (Strands strips these
 * fields when converting tools, so they're plumbed explicitly). Ignored by real providers.
 */
export interface CannedToolHints {
	examples?: Record<string, JSONValue>;
	triggers?: string[];
}

/**
 * @internal Brand applied by the per-call `tool()` factory. Not forgeable by a plain
 * object literal, so `AgentConfig.tools` only accepts factory-produced tools — which
 * is what forces every tool through the factory (and recovers precise `input` typing).
 */
declare const AGENT_TOOL_BRAND: unique symbol;

/**
 * A tool produced by the `tool()` factory handed to the `tools` callback. This is the
 * only shape the `tools` Record accepts.
 */
export type AgentTool<TContext = DefaultToolContext> = ToolDefinition<TContext, any> & {
	readonly [AGENT_TOOL_BRAND]: true;
};

/**
 * The per-call tool factory passed into the `tools` callback. Generic over each
 * tool's `parameters` so `input` is inferred individually, while `context` is fixed
 * to the Agent's `TContext` (from `toolContextSchema`). Declaring tools through this
 * factory is what makes both `input` and `context` type-safe — a plain object literal
 * cannot produce the branded {@link AgentTool} the Record requires.
 */
export type ToolFactory<TContext = DefaultToolContext> = <TParams extends z.ZodType>(
	tool: ToolDefinition<TContext, TParams>,
) => AgentTool<TContext>;

/**
 * How tools are declared on an Agent: a callback that receives the `tool()` factory
 * and returns a Record keyed by tool name.
 *
 * The callback form is what lets TypeScript infer each tool's `input` from its
 * `parameters` (a plain inline array/object collapses `input` to `any`), without
 * making the customer import a separate helper. The Record key is the tool's name.
 *
 * @example
 * ```typescript
 * new Agent(scope, 'support', {
 *   systemPrompt: '...',
 *   tools: (tool) => ({
 *     getOrderStatus: tool({
 *       description: 'Look up an order',
 *       parameters: z.object({ orderId: z.string() }),
 *       handler: async ({ input }) => db.getOrder(input.orderId), // input.orderId: string
 *     }),
 *   }),
 * });
 * ```
 */
export type ToolsConfig<TContext = DefaultToolContext> = (
	tool: ToolFactory<TContext>,
) => Record<string, AgentTool<TContext>>;

export interface AgentResult {
	text: string;
	toolCalls: ToolCallRecord[];
	usage?: TokenUsage;
}

export interface TokenUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
}

export interface ToolCallRecord {
	toolUseId: string;
	toolName: string;
	input: JSONValue;
	output: JSONValue;
	error?: string;
}

export interface StreamOptions<TContext = DefaultToolContext> {
	/**
	 * Conversation to continue. Must have been created by `createConversationId(userId)` for the
	 * same `userId`, or `stream()` throws ConversationNotFound (not checked for `inferenceOnly` agents).
	 */
	conversationId?: string;
	/**
	 * Channel ID for Realtime delivery. Defaults to conversationId or a random UUID. Empty strings are treated as unset.
	 * With persistence, and on an `inferenceOnly` agent with the default `sessionScope: 'user'`,
	 * the chunks are published on this channel scoped to `userId`; subscribe with
	 * `getChannel(channelId, { userId })`.
	 */
	channelId?: string;
	/**
	 * User ID for conversation scoping. Required when persistence is enabled, and for an
	 * `inferenceOnly` agent with the default `sessionScope: 'user'` (take it from the
	 * authenticated session); defaults to 'anonymous' only for an `inferenceOnly` agent with
	 * `sessionScope: 'shared'`.
	 */
	userId?: string;
	/**
	 * Per-call context forwarded to every tool invocation as `context`. Use it to pass
	 * request-scoped data (e.g. `userId`, tenant, auth claims) into tools.
	 *
	 * Required when the Agent declares a `toolContextSchema`; validated against it at call time.
	 */
	context?: TContext;
}

/**
 * Settings of headless runs (see {@link AgentConfig.runs}). `TOutput` is the type of a run's
 * structured result, inferred from `outputSchema`.
 */
export interface AgentRunsConfig<TContext = DefaultToolContext, TOutput = unknown> {
	/**
	 * How often a running run records that it is alive, in seconds. It also checks for a
	 * `cancelRun()` on every heartbeat, which matters while a long tool call runs: between model
	 * and tool calls the run checks for a cancel at least once a second anyway.
	 * Must be a positive number.
	 *
	 * @default 30
	 */
	heartbeatSeconds?: number;
	/**
	 * How long a run may go without a heartbeat (or, while queued, without starting) before
	 * `getRun()` reports it as `failed` with cause `'lost'`, in seconds. Covers a runtime that
	 * crashed or was replaced mid-run. Must be greater than `heartbeatSeconds`, otherwise the
	 * constructor throws `AgentErrors.InvalidModelConfig`.
	 *
	 * @default 180
	 */
	lostAfterSeconds?: number;
	/**
	 * Zod schema the result of every run must match. The model is asked to answer through a
	 * structured-output tool, and the validated value is returned as `AgentRun.output`. A model that
	 * does not produce a valid value fails the run with cause `'model'`. Applies to runs only, not
	 * to `stream()`.
	 */
	outputSchema?: z.ZodType<TOutput>;
	/**
	 * Decides whether a run's result means the job was done. Called once per attempt, after the
	 * turn finished and its output passed `outputSchema` (`output` is `undefined` without a schema).
	 * Return nothing to keep the run `succeeded`. Return `{ failed: message }` to end it as `failed`
	 * with cause `'output'`: `error` is the message (at most 500 characters, longer ones are cut),
	 * `retryable` is false, and `text` and `output` are still stored and returned by `getRun()`.
	 * A `checkOutput` that throws fails the run the same way with a generic `error`; the thrown
	 * error is only logged.
	 *
	 * Runs where the turn runs: in-process locally, inside the AgentCore Runtime on AWS.
	 *
	 * @example
	 * ```ts
	 * runs: {
	 *   outputSchema: z.object({ status: z.enum(['done', 'failed']), summary: z.string() }),
	 *   // The model reports its own failure: record it as the run's status.
	 *   checkOutput: (output) => (output.status === 'failed' ? { failed: output.summary } : undefined),
	 * }
	 * ```
	 */
	// Method syntax on purpose: its parameters are checked bivariantly, so a config typed for one
	// schema's output stays assignable to the untyped `AgentConfig` (the CDK entry takes that).
	checkOutput?(output: TOutput, run: AgentRunOutputCheck<TContext>): AgentRunOutputVerdict | Promise<AgentRunOutputVerdict>;
	/**
	 * How many attempts a run with an `idempotencyKey` gets in total. A resubmit with the same key
	 * starts the next attempt only while the run ended as `failed` with cause `'lost'` or `'dispatch'`
	 * (infrastructure failures) and fewer than this many attempts were made. A model, tool, budget or
	 * timeout outcome is never retried. A positive integer.
	 *
	 * @default 3
	 */
	maxAttempts?: number;
}

/**
 * Lifecycle state of a headless run. `succeeded`, `failed`, `stopped` and `cancelled` are final.
 * `stopped` means the run reached a limit the caller set (`timeoutMinutes`, `maxLlmCalls`,
 * `maxToolIterations`); `failed` means something went wrong.
 */
export type AgentRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped' | 'cancelled';

/**
 * Why a run did not succeed.
 *
 * - `'lost'`: the run stopped sending heartbeats (or never started), for example because its runtime crashed.
 * - `'timeout'`: the run passed `timeoutMinutes` (status `stopped`).
 * - `'budget'`: the run hit `maxLlmCalls` or `maxToolIterations` (status `stopped`).
 * - `'model'`: the model failed, could not be invoked, or did not produce a valid `outputSchema` value.
 * - `'error'`: any other failure, such as a tool or storage error.
 * - `'cancelled'`: `cancelRun()` was called.
 * - `'interrupt'`: a tool asked for approval, which a headless run cannot give.
 * - `'dispatch'`: the run could not be handed to the runtime.
 * - `'output'`: `runs.checkOutput` rejected the run's result (or threw).
 */
export type AgentRunCause = 'lost' | 'timeout' | 'budget' | 'model' | 'error' | 'cancelled' | 'interrupt' | 'dispatch' | 'output';

/** The run whose output `AgentRunsConfig.checkOutput` checks. */
export interface AgentRunOutputCheck<TContext = DefaultToolContext> {
	/** Id of the run, as returned by `submit()`. */
	runId: string;
	/** Attempt number, starting at 1. */
	attempt: number;
	/** The tool context the run was submitted with. */
	context: TContext | undefined;
}

/**
 * What `AgentRunsConfig.checkOutput` returns: nothing to keep the run `succeeded`, or
 * `{ failed: message }` to end it as `failed` with cause `'output'`.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: `void` lets a checkOutput with a body and no `return` type-check.
export type AgentRunOutputVerdict = void | undefined | { failed: string };

/** Options of `submit()`. */
export interface SubmitOptions<TContext = DefaultToolContext> {
	/**
	 * Who the run belongs to, for example a tenant or user id. The `idempotencyKey` and `sessionKey`
	 * are scoped to it: the same key under two owners gives two runs and two sessions. Returned as
	 * `AgentRun.owner`, and the partition `listRuns()` reads. This is not authorization: the app
	 * still checks that its caller may act for this owner. 1 to 512 characters, not starting with
	 * `bb-agent.` (reserved). Runs submitted without it share one default owner.
	 */
	owner?: string;
	/**
	 * Makes `submit()` idempotent: every call with the same key (and `owner`) returns the same
	 * `runId`, and only the first one starts a run (`created: true`). Later calls return
	 * `created: false`. A later call must send the same `input` and `context` (compared by a hash of
	 * their JSON, key order ignored), or it throws `AgentErrors.InvalidUsage`.
	 *
	 * When the run ended as `failed` with cause `'lost'` or `'dispatch'` (`retryable: true`), a later
	 * call starts its next attempt instead and returns `created: true`, up to `runs.maxAttempts`
	 * attempts. 1 to 512 characters.
	 */
	idempotencyKey?: string;
	/**
	 * Runs with the same key (and `owner`) share one agent session, so a run sees the history of
	 * the earlier runs. Without it each run starts with an empty session. 1 to 512 characters. Runs
	 * that share a key must not overlap in time: the session is not locked.
	 */
	sessionKey?: string;
	/**
	 * Per-call context forwarded to every tool invocation as `context`, as in `stream()`. Required
	 * when the agent declares a `toolContextSchema`. Must be JSON-serializable, at most 64 KiB as JSON.
	 */
	context?: TContext;
	/** Stops the run after this many minutes (status `stopped`, cause `'timeout'`). A positive integer up to 480. */
	timeoutMinutes?: number;
}

/** Returned by `submit()`. */
export interface SubmitResult {
	/** Id of the run. Pass it to `getRun()` and `cancelRun()`. */
	runId: string;
	/**
	 * False when a run with the same `idempotencyKey` already existed and no new run or attempt was
	 * started. True for a new run, and for a new attempt of a retryable run (see `idempotencyKey`).
	 */
	created: boolean;
}

/**
 * A headless run, as returned by `getRun()`, `waitForRun()` and `cancelRun()`. Times are epoch
 * milliseconds. `TOutput` is the type of `runs.outputSchema` (`unknown` without one).
 */
export interface AgentRun<TOutput = unknown> {
	/** Id of the run, as returned by `submit()`. */
	runId: string;
	/** The `owner` the run was submitted with. Absent for a run submitted without one. */
	owner?: string;
	/** The `idempotencyKey` the run was submitted with. */
	idempotencyKey?: string;
	/** The `sessionKey` the run was submitted with. */
	sessionKey?: string;
	/** The prompt the run was submitted with. */
	input: string;
	/** The tool context the run was submitted with, after a JSON round trip. */
	context?: JSONValue;
	/** Where the run is in its lifecycle. */
	status: AgentRunStatus;
	/** Attempt number, starting at 1. */
	attempt: number;
	/** When `submit()` recorded the run. */
	createdAt: number;
	/** Last write of the run's record, heartbeats included. */
	updatedAt: number;
	/** When a runtime started the run. */
	startedAt?: number;
	/** When the run reached its final status. */
	endedAt?: number;
	/** Last time the running run reported that it is alive. */
	heartbeatAt?: number;
	/** Time after which the run is stopped, from `timeoutMinutes`. */
	deadlineAt?: number;
	/**
	 * True once `cancelRun()` was called. A run whose turn finished before the runner saw the cancel
	 * keeps the outcome of that turn (for example `succeeded`) with this flag set.
	 */
	cancelRequested: boolean;
	/** Set when the run ended without succeeding. */
	cause?: AgentRunCause;
	/** The `AgentErrors` name the failure was classified as, when it was classified. */
	errorName?: string;
	/** Client-safe error message: a branded Building Block error's message, or `'Internal error'`. */
	error?: string;
	/**
	 * Whether submitting the same input again could succeed: true for `'lost'` and `'dispatch'`
	 * while the run has attempts left (`runs.maxAttempts`). With an `idempotencyKey`, a resubmit with
	 * the same key then starts the next attempt.
	 */
	retryable?: boolean;
	/** Token usage of the run, once it succeeded, or failed with cause `'output'`. */
	usage?: TokenUsage;
	/** The final response text, once the run succeeded, or failed with cause `'output'`. */
	text?: string;
	/**
	 * The value matching `runs.outputSchema`, once the run succeeded with a schema configured, or
	 * failed with cause `'output'` (the value `runs.checkOutput` rejected).
	 *
	 * Checked against the agent's current `runs.outputSchema` on every read, so the type holds even
	 * for a run recorded before the schema changed: a stored value that no longer matches is left
	 * out and `outputInvalid` is set. The check parses the stored value again, so a schema that
	 * transforms its input (for example `z.string().transform(Number)`) must also accept its own
	 * output.
	 */
	output?: TOutput;
	/**
	 * True when the run has a stored `output` that does not match the agent's current
	 * `runs.outputSchema` (typically a run recorded before the schema changed). `output` is then
	 * absent; `text` is still there.
	 */
	outputInvalid?: boolean;
	/**
	 * True when the run succeeded but its stored result is gone (for example, deleted from the
	 * session bucket before the record expired). `text` and `output` are then absent.
	 */
	resultMissing?: boolean;
}

/** Options of `waitForRun()`. */
export interface WaitForRunOptions {
	/**
	 * How long to wait for the run to reach a final status, in seconds. When it passes first,
	 * `waitForRun()` returns the run as it is then. At most 480 minutes (28,800 seconds).
	 *
	 * @defaultValue 600
	 */
	timeoutSeconds?: number;
	/**
	 * How often to read the run, in seconds. Each read is a `getRun()`, so it also records a run
	 * that died as lost.
	 *
	 * @defaultValue 2
	 */
	pollIntervalSeconds?: number;
}

/** Options of `listRuns()`. */
export interface ListRunsOptions {
	/** The owner whose runs to list, as passed to `submit()`. Without it, the runs submitted without an owner. */
	owner?: string;
	/** Only runs with this status. */
	status?: AgentRunStatus;
	/**
	 * Largest number of runs to return, 1 to 100.
	 *
	 * @default 25
	 */
	limit?: number;
	/** The `cursor` of the previous page, to read the next one. */
	cursor?: string;
}

/** A run as listed by `listRuns()`: its state without input, context or result. Times are epoch milliseconds. */
export interface AgentRunSummary {
	/** Id of the run, as returned by `submit()`. */
	runId: string;
	/** The `owner` the run was submitted with. Absent for a run submitted without one. */
	owner?: string;
	/** The `sessionKey` the run was submitted with. */
	sessionKey?: string;
	/** Where the run is in its lifecycle, as last recorded (see `listRuns()`). */
	status: AgentRunStatus;
	/** Set when the run ended without succeeding. */
	cause?: AgentRunCause;
	/** Attempt number, starting at 1. */
	attempt: number;
	/** When `submit()` recorded the run. */
	createdAt: number;
	/** Last write of the run's record, heartbeats included. */
	updatedAt: number;
	/** Token usage of the run, once recorded. */
	usage?: TokenUsage;
}

/** Returned by `listRuns()`. */
export interface ListRunsResult {
	/** The runs of this page, newest first. */
	runs: AgentRunSummary[];
	/** Pass to the next `listRuns()` call with the same `owner` and `status` to read the next page. Absent at the end. */
	cursor?: string;
}

/**
 * Returned by stream(). Provides the channelId and server-side convenience methods.
 *
 * Safe to return directly from API methods — `toJSON()` serializes to
 * `{ channelId, channel: null, dispatchId }`. `channelId` and `dispatchId` are meaningful client-side;
 * `channel` is explicitly `null` to signal the live handle is server-side only,
 * and the `complete()` helper is dropped (functions don't serialize).
 */
export interface AgentStreamResult {
	/**
	 * Realtime channel ID where chunks are published (the one you passed, or the default). With
	 * persistence it is scoped to the caller: subscribe with `getChannel(channelId, { userId })`.
	 */
	channelId: string;
	/**
	 * Id of this turn: the {@link AgentStreamChunk.dispatchId} of its chunks and the
	 * {@link Message.dispatchId} of the messages it saves. Return it to the client with the rest of
	 * this object, so `createChat` can tell this turn from the others of the conversation. Opaque.
	 * `stream()` always sets it. Optional so that a result typed before it existed still type-checks.
	 */
	dispatchId?: string;
	/**
	 * Realtime channel handle (server-side only). Nulled by `toJSON()` — clients subscribe from `channelId` instead.
	 *
	 * @remarks
	 * Unlike `RealtimeChannel.toJSON()` which produces a hydratable descriptor, this is nulled
	 * because it's a `Promise` that can't round-trip. Clients reconstruct a subscribe-only
	 * channel from `channelId` via the `useChat` `subscribe` callback.
	 */
	channel: Promise<RealtimeChannel<AgentStreamChunk>>;
	/**
	 * Wait for the complete response (server-side). Resolves when the done chunk arrives.
	 *
	 * Rejects on an `error` chunk (`AgentErrors.StreamFailed`, or the error the server classified,
	 * e.g. `AgentErrors.ModelUnavailable`) and with an `InterruptError` on an `interrupt` chunk.
	 * It doesn't have to be called before the turn ends: the turn records its final chunk before
	 * publishing it, and this reads that record as well as listening on the channel, so it settles
	 * even if the turn already finished. On AWS the record can be read for a day; locally it stays
	 * in `.cdk-blocks/local/data`. Once the turn ended with `done` or an error, calling it again returns the same
	 * outcome. After an `InterruptError`, calling it again waits for the turn that resumes this one,
	 * ignoring the paused turn's final chunk (see {@link AgentStreamChunk.dispatchId}).
	 *
	 * There is no timeout, since a turn can run for hours. Inside an API method, bound the wait
	 * yourself: API Gateway ends a request after about 29 seconds.
	 */
	complete: () => Promise<AgentStreamChunk>;
	/** Only `{ channelId, channel: null, dispatchId }` is serialized when this object crosses the RPC boundary. */
	toJSON(): { channelId: string; channel: null; dispatchId?: string };
}

export interface AgentStreamChunk {
	type: 'text-delta' | 'tool-call' | 'tool-result' | 'done' | 'error' | 'interrupt';
	text?: string;
	toolName?: string;
	input?: JSONValue;
	usage?: TokenUsage;
	/**
	 * Set on an `error` chunk. The message of a branded Building Block error, or `'Internal error'`
	 * for any other failure (raw model/SDK/storage text never reaches the client; it is logged
	 * server-side).
	 */
	error?: string;
	/**
	 * On an `error` chunk, the `AgentErrors` name the failure was classified as (for example
	 * `ModelUnavailableException` for a Bedrock model the account cannot invoke). Absent for an
	 * unclassified failure, which clients surface as `StreamFailed`.
	 */
	errorName?: string;
	interrupts?: Array<{ id: string; name: string; reason?: any }>;
	/**
	 * The id of the `stream()` or `resume()` dispatch that published the chunk. The turns of a
	 * conversation share a channel: `complete()` and the chat clients use it to ignore another
	 * dispatch's chunks (for example a paused turn's interrupt that arrives after `resume()`).
	 * Opaque; absent on chunks from an agent runtime that predates it.
	 */
	dispatchId?: string;
	/**
	 * The ids of the interrupts that the turn's `resume()` answered; empty for a turn of `stream()`. The
	 * client that sent the answers recognizes the turn by them. Absent on chunks from an agent runtime
	 * that predates it.
	 */
	resumedInterruptIds?: string[];
}

export interface MessageMetadata {
	toolName?: string;
	toolInput?: JSONValue;
	toolOutput?: JSONValue;
	/**
	 * On an `assistant` row, the tokens the turn used. A turn stopped by a cap or failed records the
	 * model calls that completed; absent when it failed before any did.
	 */
	usage?: TokenUsage;
	latencyMs?: number;
	/**
	 * Why a turn ended early: a cap's stop reason, or a failed turn's client-safe message (a branded
	 * Building Block error's message, or `'Internal error'`).
	 */
	error?: string;
	/**
	 * On a row where the turn errored, the `AgentErrors` name the failure was classified as (for
	 * example `ModelUnavailableException`). Absent for an unclassified failure.
	 */
	errorName?: string;
}

export interface Message {
	messageId: string;
	role: 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'approval' | 'interrupt';
	content: string;
	contentType: 'text' | 'image' | 'audio' | 'video' | 'document';
	createdAt: number;
	/**
	 * The `stream()` or `resume()` dispatch that wrote this message (see
	 * {@link AgentStreamResult.dispatchId}). Absent on `approval` messages, which are saved before the
	 * resumed turn runs, and on messages saved before this field existed. Pass it on to the chat client.
	 */
	dispatchId?: string;
	/**
	 * The ids of the interrupts that the turn's `resume()` answered; empty for a turn of `stream()`.
	 * Absent on the same messages as `dispatchId`.
	 */
	resumedInterruptIds?: string[];
	metadata: MessageMetadata;
}

export interface Conversation {
	conversationId: string;
	name: string;
	createdAt: number;
	updatedAt: number;
}
