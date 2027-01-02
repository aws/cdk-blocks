// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Keeps the chunks a turn publishes under Realtime's message size limit. Realtime refuses a
 * publish whose message is over the limit, so an answer longer than about 128 KiB failed the turn
 * after the model had produced all of it. Internal: not in the package's export map.
 */

/**
 * Largest message Realtime publishes, in UTF-8 bytes: API Gateway's 128 KiB WebSocket message
 * limit. Same value as `MAX_MESSAGE_BYTES` in bb-realtime's `src/utils.ts` (`validatePublishSize`),
 * which isn't exported; keep the two in step.
 */
const MAX_REALTIME_MESSAGE_BYTES = 131_072;

/**
 * Bytes kept free under {@link MAX_REALTIME_MESSAGE_BYTES}, so a chunk sized here still fits if
 * Realtime's message envelope grows a little.
 */
const ENVELOPE_HEADROOM_BYTES = 1024;

/** The size a chunk is cut to fit. */
export const PUBLISH_BUDGET_BYTES = MAX_REALTIME_MESSAGE_BYTES - ENVELOPE_HEADROOM_BYTES;

/**
 * A text this short can't make a chunk too large: JSON writes a UTF-16 code unit in at most 6
 * bytes, and the rest of a chunk (the channel path, at most 1,024 bytes, and a few ids) is far
 * below what is left. Lets the common small delta skip measuring.
 */
const ALWAYS_FITS_TEXT_LENGTH = 16 * 1024;

/**
 * The size of the message Realtime sends for `data` on `fullChannel`, as `validatePublishSize`
 * in bb-realtime's `src/utils.ts` measures it.
 */
export function publishedMessageBytes(fullChannel: string, data: unknown): number {
	return Buffer.byteLength(JSON.stringify({ type: 'message', channel: fullChannel, data }), 'utf8');
}

/** Whether a chunk with this text may need measuring (see {@link ALWAYS_FITS_TEXT_LENGTH}). */
export function mayExceedPublishBudget(text: string | undefined): boolean {
	return text !== undefined && text.length > ALWAYS_FITS_TEXT_LENGTH;
}

/** Bytes `text` takes inside a JSON message (its quotes left out). */
function jsonBytes(text: string): number {
	return Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;
}

/**
 * Cut `text` into consecutive pieces that each take at most `budgetBytes` inside a JSON message.
 * Joined, the pieces are `text` again: a surrogate pair is never split, so each piece is
 * well-formed whenever `text` is. Escapes (`\"`, `\n`, `\u0000`) and multi-byte characters are
 * counted at their encoded size.
 *
 * @param budgetBytes - at least 12: two code units take at most that much (an escaped control
 *   character or lone surrogate is 6 bytes), so every piece makes progress.
 */
export function splitTextForPublish(text: string, budgetBytes: number): string[] {
	if (budgetBytes < 12) throw new RangeError(`budgetBytes must be at least 12 (got ${budgetBytes})`);
	const pieces: string[] = [];
	let start = 0;
	while (start < text.length) {
		// A code unit takes at least one byte, so a piece never has more code units than bytes.
		let end = Math.min(text.length, start + budgetBytes);
		let bytes = jsonBytes(text.slice(start, end));
		while (bytes > budgetBytes) {
			// Shrink in proportion to the overshoot, by at least one code unit.
			end = start + Math.min(end - start - 1, Math.floor(((end - start) * budgetBytes) / bytes));
			bytes = jsonBytes(text.slice(start, end));
		}
		const splitsPair = isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end));
		if (end < text.length && splitsPair) end--;
		pieces.push(text.slice(start, end));
		start = end;
	}
	return pieces;
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}
