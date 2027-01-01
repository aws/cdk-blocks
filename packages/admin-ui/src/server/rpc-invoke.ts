// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Posts one JSON-RPC call at a resolved endpoint and turns the outcome into a
 * result the user can read.
 *
 * Four outcomes are four different diagnoses:
 *
 *   1. The call never went out — a malformed method, caught here rather than
 *      posted. `transportErrorCode: 'BAD_METHOD'`, `httpStatus: 0`.
 *   2. The call could not reach anything. Split in two on purpose: `'TIMEOUT'`
 *      means "your app is slow / wedged", `'UNREACHABLE'` means "nothing is
 *      listening". They lead to different next steps.
 *   3. The app answered with an HTTP status. That status is reported VERBATIM: a
 *      401 from the app's own auth is a result to inspect, not a failure of the
 *      dashboard, so it is never rewritten into an error of ours.
 *   4. The app answered 200 carrying a JSON-RPC error envelope. `ok` is still
 *      true, because transport succeeded; the error surfaces in `rpcError` with
 *      its `kind`.
 *
 * `ok` therefore means TRANSPORT success only — a response was received — and
 * nothing about whether the method did what was asked.
 */

import type { RpcInvokeResponse } from '../contract/v1.js';
import {
	type RpcErrorInfo,
	encodeRpcRequest,
	extractRpcError,
	isRpcEnvelope,
	isValidRpcMethod,
	legacyRpcUrl,
} from './rpc-codec.js';

/** Default call budget. Long enough for a cold Lambda, short enough to not hang a page. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Cap on a non-JSON body kept as text.
 *
 * An HTML error page is diagnostic in its first few hundred bytes; the rest is
 * boilerplate that would be pushed through a JSON response for nothing. The cap
 * is REPORTED alongside the text (`truncated`, `totalLength`) so a short body and
 * a clipped one are never confused.
 */
const NON_JSON_BODY_CAP = 4_096;

export interface InvokeParams {
	/** Already resolved and validated server-side by `rpc-endpoint.ts`. */
	endpoint: string;
	/** `namespace.method`. */
	method: string;
	params: unknown[];
	timeoutMs?: number;
	/** Test seam. Tests must never reach a socket, not even loopback. */
	fetchImpl?: typeof fetch;
	/** Test seam for `durationMs`, so a timing assertion is not wall-clock dependent. */
	now?: () => number;
}

/**
 * A non-JSON response body, preserved as what actually came back.
 *
 * `await response.json()` throws on an API Gateway HTML page or a proxy's
 * plain-text 502, and the reference's `.catch(() => null)` turns the single most
 * diagnostic artefact of the whole call into `null`. The body is read as text and
 * only then parsed, so a body that is not JSON is still evidence.
 */
export interface NonJsonBody {
	nonJsonBody: string;
	contentType: string;
	/** True when the text was clipped at `cap`. */
	truncated?: boolean;
	/** The cap applied, stated so the truncation is self-describing. */
	cap?: number;
	/** Length of the untruncated text. */
	totalLength?: number;
}

/**
 * The invoke outcome, minus the fields the route layer owns (`apiVersion`,
 * `stage`, `mode`).
 *
 * `rpcError` is narrowed to the codec's `RpcErrorInfo`, which adds `kind`
 * ('application' for a positive code, 'protocol' for a reserved `-32xxx`) and
 * `retriable` on top of the contract's `{ code?, message, name? }`. It widens
 * back to the contract shape, so a route can return this unchanged; keeping the
 * richer type here means a caller can act on the distinction instead of
 * re-deriving it from a bare number.
 */
export type InvokeResult = Omit<RpcInvokeResponse, 'apiVersion' | 'stage' | 'mode' | 'rpcError'> & {
	rpcError?: RpcErrorInfo;
};

/**
 * Invokes `method` at `endpoint`. Never rejects: a bad method, a timeout and a
 * dead server are all results, because each of them is something the user asked
 * to find out.
 */
export async function invokeRpc(params: InvokeParams): Promise<InvokeResult> {
	const { endpoint, method, params: callParams, timeoutMs = DEFAULT_TIMEOUT_MS } = params;
	const fetchImpl = params.fetchImpl ?? fetch;
	const now = params.now ?? Date.now;

	if (!isValidRpcMethod(method)) {
		return {
			endpoint,
			ok: false,
			// No request was made, so there is no status to report.
			httpStatus: 0,
			durationMs: 0,
			body: null,
			transportErrorCode: 'BAD_METHOD',
			rpcError: {
				message: `'${method}' is not a valid method name. Expected 'namespace.method'.`,
				kind: 'protocol',
			},
		};
	}

	const body = encodeRpcRequest(method, callParams);
	const startedAt = now();

	let response: Response;
	let calledEndpoint = endpoint;
	const post = (url: string) =>
		fetchImpl(url, {
			method: 'POST',
			// Content-Type and NOTHING else. The endpoint comes from configuration, so a
			// forwarded `Cookie` or credential would go to whatever host it names. A 401
			// is a legitimate result (outcome 3). A credential path needs its own threat
			// model (D25).
			headers: { 'content-type': 'application/json' },
			body,
			signal: AbortSignal.timeout(timeoutMs),
		});
	try {
		response = await post(endpoint);
		// Only an older dev server's route-not-found 404 is retried at the legacy path.
		// A 404 JSON-RPC envelope comes from a dispatched method and must not run twice.
		const legacy = response.status === 404 ? legacyRpcUrl(endpoint) : undefined;
		if (legacy && !isRpcEnvelope(await readJson(response.clone()))) {
			response = await post(legacy);
			calledEndpoint = legacy;
		}
	} catch (error) {
		// Outcome 2. Duration is reported even here: how long a call took before
		// failing is often the whole diagnosis — an instant failure is a refused
		// connection, a slow one is a black hole.
		const durationMs = now() - startedAt;
		const timedOut = isTimeout(error);
		return {
			endpoint,
			ok: false,
			httpStatus: 0,
			durationMs,
			body: null,
			transportErrorCode: timedOut ? 'TIMEOUT' : 'UNREACHABLE',
			rpcError: {
				message: timedOut
					? `The call did not complete within ${timeoutMs}ms.`
					: `Could not reach ${endpoint}: ${describeError(error)}`,
				kind: 'protocol',
			},
		};
	}

	const parsedBody = await readBody(response);
	const durationMs = now() - startedAt;
	// The body is NOT redacted. The data browser masks fields because it bulk-
	// displays records the user never asked for individually; here the user named
	// one method and asked what it returns, so masking part of the answer would
	// corrupt the thing being inspected — and would make the playground useless
	// for the case it is most needed, debugging an auth or token flow.
	const rpcError = extractRpcError(parsedBody);
	return {
		endpoint: calledEndpoint,
		ok: true,
		httpStatus: response.status,
		durationMs,
		body: parsedBody,
		...(rpcError ? { rpcError } : {}),
	};
}

/** The response body parsed as JSON, or `undefined` when it is not JSON. */
async function readJson(response: Response): Promise<unknown> {
	try {
		return JSON.parse(await response.text());
	} catch {
		return undefined;
	}
}

/**
 * Reads the response as text, then tries to parse it.
 *
 * Text-first is the whole point: parse-first loses the body on any response that
 * is not JSON, which is exactly the set of responses worth looking at.
 */
async function readBody(response: Response): Promise<unknown> {
	const contentType = response.headers.get('content-type') ?? '';
	let text: string;
	try {
		text = await response.text();
	} catch (error) {
		// A body that fails mid-stream still gets reported as what it was.
		return {
			nonJsonBody: `<unreadable response body: ${describeError(error)}>`,
			contentType,
		} satisfies NonJsonBody;
	}

	if (text === '') {
		// An empty body is a fact about the response, not an absent one. The
		// reference reports it as `null`, indistinguishable from JSON `null`.
		return { nonJsonBody: '', contentType } satisfies NonJsonBody;
	}

	try {
		return JSON.parse(text);
	} catch {
		return truncateBody(text, contentType);
	}
}

/** Clips an over-long body and states the cap, so truncation is visible. */
function truncateBody(text: string, contentType: string): NonJsonBody {
	if (text.length <= NON_JSON_BODY_CAP) return { nonJsonBody: text, contentType };
	return {
		nonJsonBody: text.slice(0, NON_JSON_BODY_CAP),
		contentType,
		truncated: true,
		cap: NON_JSON_BODY_CAP,
		totalLength: text.length,
	};
}

/**
 * Whether a thrown fetch error is a timeout rather than a connection failure.
 *
 * `AbortSignal.timeout` rejects with a `TimeoutError` DOMException; an
 * `AbortController` abort gives `AbortError`. Both are treated as a timeout —
 * the call was cut short by us, not refused by the network — while a
 * `TypeError: fetch failed` (ECONNREFUSED, DNS) is unreachable.
 */
function isTimeout(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const name = (error as { name?: unknown }).name;
	return name === 'TimeoutError' || name === 'AbortError';
}

/** A message for a thrown value of unknown shape, without leaking a stack. */
function describeError(error: unknown): string {
	if (error instanceof Error) {
		const cause = (error as { cause?: unknown }).cause;
		const causeCode = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
		return typeof causeCode === 'string' ? `${error.message} (${causeCode})` : error.message;
	}
	return String(error);
}
