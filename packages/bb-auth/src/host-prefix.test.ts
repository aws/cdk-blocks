// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `session.hostPrefix` through the block: sign-in issues `__Host-auth_<fullId>`,
 * `requireAuth` reads it, sign-out clears it, and a cookie planted under the
 * plain name (as a sibling subdomain could) is never read.
 */

import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { _resetHostPrefixWarnings, signSessionId } from './cookies.js';
import { AuthErrors } from './errors.js';
import { Browser, makeAuth, makeContext, setCookieFor, TEST_SECRET } from './test-helpers.js';

let before: string | undefined;
beforeEach(() => {
	rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
	// An HTTPS deploy: the prefix applies (it is left off in a local process).
	before = process.env.BLOCKS_DEPLOYMENT_TYPE;
	process.env.BLOCKS_DEPLOYMENT_TYPE = 'production';
});
afterEach(() => {
	rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
	if (before === undefined) delete process.env.BLOCKS_DEPLOYMENT_TYPE;
	else process.env.BLOCKS_DEPLOYMENT_TYPE = before;
	_resetHostPrefixWarnings();
});

async function signedIn(hostPrefix: boolean) {
	const h = makeAuth({ session: { hostPrefix } });
	h.native.addUser('alice', 'Passw0rd!', [], { email: 'alice@example.com' });
	const b = new Browser();
	const r = await b.request((ctx) => h.auth.signIn('alice', 'Passw0rd!', ctx));
	assert.strictEqual(r.status, 'signedIn');
	return { h, b, prefixed: `__Host-${h.cookieName}` };
}

describe('session.hostPrefix: true', () => {
	test('sign-in sets __Host-auth_<fullId> (Secure, Path=/, no Domain) and nothing under the plain name', async () => {
		const { h, b, prefixed } = await signedIn(true);
		const line = setCookieFor(b.lastSetCookies, prefixed);
		assert.ok(line, b.lastSetCookies.join('\n'));
		assert.match(line, /; Secure; Path=\//);
		assert.doesNotMatch(line, /Domain=/i);
		assert.strictEqual(setCookieFor(b.lastSetCookies, h.cookieName), undefined);
		assert.deepStrictEqual([...b.jar.keys()], [prefixed]);
	});

	test('requireAuth reads the prefixed cookie; sign-out clears it under the same name', async () => {
		const { h, b, prefixed } = await signedIn(true);
		assert.strictEqual((await b.request((ctx) => h.auth.requireAuth(ctx))).username, 'alice');
		await b.request((ctx) => h.auth.signOut(ctx));
		const cleared = setCookieFor(b.lastSetCookies, prefixed);
		assert.ok(cleared?.includes('Max-Age=0') && cleared.includes('; Secure; Path=/'), cleared);
		assert.strictEqual(b.jar.size, 0);
		await assert.rejects(
			b.request((ctx) => h.auth.requireAuth(ctx)),
			{ name: AuthErrors.NotAuthenticated },
		);
	});

	test('a valid session cookie planted under the plain name is not read', async () => {
		const { h, b } = await signedIn(true);
		// The attacker's own valid session, re-sent under the unprefixed name a sibling can set.
		const value = [...b.jar.values()][0];
		const ctx = makeContext(`${h.cookieName}=${value}`);
		await assert.rejects(h.auth.requireAuth(ctx), { name: AuthErrors.NotAuthenticated });
	});

	test('a session from before the switch (plain name) is signed out, not read', async () => {
		const h = makeAuth({ session: { hostPrefix: true } });
		const ctx = makeContext(`${h.cookieName}=${signSessionId('old-session', TEST_SECRET)}`);
		await assert.rejects(h.auth.requireAuth(ctx), { name: AuthErrors.NotAuthenticated });
	});
});

describe('session.hostPrefix off (the default)', () => {
	test('sign-in keeps auth_<fullId>', async () => {
		const { h, b } = await signedIn(false);
		assert.deepStrictEqual([...b.jar.keys()], [h.cookieName]);
	});
});
