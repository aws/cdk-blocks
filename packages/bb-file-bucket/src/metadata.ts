// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * How user metadata values travel in S3's `x-amz-meta-*` headers.
 *
 * S3 stores any Unicode value, but a header can only carry US-ASCII safely: the
 * SDK's request with `é` in it fails signature validation, and Node refuses to
 * send `日本` at all. S3's own form for such a value, which it also uses in its
 * responses, is an RFC 2047 encoded word: `=?UTF-8?B?<base64>?=`. `put()` sends
 * that form and `get()` decodes it.
 */

/** Printable US-ASCII (0x20–0x7E) plus horizontal tab: sent as is. */
const PRINTABLE_ASCII = /^[\t\x20-\x7e]*$/;

/** One UTF-8 encoded word, in base64 (`B`) or quoted (`Q`) form. */
const ENCODED_WORD = /^=\?utf-8\?([bq])\?([^?]*)\?=$/i;

/**
 * The header form of a metadata value: unchanged when it is printable US-ASCII,
 * otherwise one RFC 2047 encoded word. One word whatever the length, as S3 writes
 * it, so no separator can end up in the value.
 */
export function encodeMetadataValue(value: string): string {
	return PRINTABLE_ASCII.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** The bytes of a quoted (`Q`) encoded word: `_` is a space and `=XX` a byte. */
function quotedBytes(text: string): Buffer {
	const latin1 = text
		.replace(/_/g, ' ')
		.replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
	return Buffer.from(latin1, 'latin1');
}

/**
 * The value behind a metadata header. A value made only of UTF-8 encoded words
 * (several are separated by a space, which is not part of the value) is decoded.
 * Anything else, including a word that is not valid UTF-8, is returned unchanged.
 */
export function decodeMetadataValue(header: string): string {
	const parts: Buffer[] = [];
	for (const word of header.split(' ')) {
		const match = ENCODED_WORD.exec(word);
		if (!match) return header;
		parts.push(match[1].toLowerCase() === 'b' ? Buffer.from(match[2], 'base64') : quotedBytes(match[2]));
	}
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
	} catch {
		return header;
	}
}

/** Apply `convert` to every value, keeping the keys. */
function mapValues(metadata: Record<string, string>, convert: (value: string) => string): Record<string, string> {
	return Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, convert(value)]));
}

/** {@link encodeMetadataValue} on every value. */
export function encodeMetadata(metadata: Record<string, string>): Record<string, string> {
	return mapValues(metadata, encodeMetadataValue);
}

/** {@link decodeMetadataValue} on every value. */
export function decodeMetadata(metadata: Record<string, string>): Record<string, string> {
	return mapValues(metadata, decodeMetadataValue);
}
