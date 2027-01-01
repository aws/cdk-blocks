// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Bearer-token authentication for the guards (`allowBearerAuth`).
 *
 * The native SDKs (Dart's `BlocksClient` with an `AuthProvider`, or app code
 * on Swift / Kotlin) send `Authorization: Bearer <access token>` instead of a
 * cookie. With `allowBearerAuth: true`, `requireAuth` / `requireRole` /
 * `checkAuth` / `getCurrentUser` / `getAuthSession` accept such a token —
 * matching `AuthOIDC` on the wire, so the SDKs work unchanged.
 *
 * Only the guards accept a bearer token. It is not checked against the session
 * store, so it outlives `signOut()` until it expires. DESIGN.md, "Bearer tokens",
 * has the precedence, verification and error rules.
 *
 * This module holds the engine-agnostic, pure part; the verifiers live with
 * their layer (`bearer-cognito.ts` for AWS, `bearer-mock.ts` locally) and the
 * direct engine.
 *
 * @internal
 */

import { cognitoFederatedProviders } from './cdk/contract.js';
import type { BearerClientKind } from './engines/types.js';
import type { ResolvedAuthOptions } from './resolve-options.js';
import type { SessionIdentity } from './sessions.js';
import { resolveSignInMode } from './sign-in-mode.js';

/**
 * The token of an `Authorization: Bearer <token>` header (scheme matched
 * case-insensitively, RFC 7235), or `null` when there is none.
 *
 * @internal
 */
export function bearerTokenOf(headers: Headers): string | null {
	const value = headers.get('authorization');
	if (!value) return null;
	const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(value);
	return match ? match[1] : null;
}

/**
 * The JOSE header's `alg` of a compact JWT, or `''` when it has none or does
 * not parse.
 *
 * @internal
 */
export function jwtHeaderAlg(token: string): string {
	try {
		const header: unknown = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8'));
		const alg: unknown = typeof header === 'object' && header !== null ? Reflect.get(header, 'alg') : undefined;
		return typeof alg === 'string' ? alg : '';
	} catch {
		return '';
	}
}

function stringClaim(claims: Record<string, unknown>, key: string): string {
	const v = claims[key];
	return typeof v === 'string' ? v : '';
}

function numberClaim(claims: Record<string, unknown>, key: string): number {
	const v = claims[key];
	return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * The configured Cognito-federated provider a pool username belongs to.
 * Cognito names a federated user `<ProviderName>_<idp user id>`; the match on
 * the provider name is case-insensitive. `undefined` for a pool (password)
 * user, or a prefix no configured provider owns.
 *
 * @internal
 */
function federatedProviderOfUsername(username: string, options: ResolvedAuthOptions): string | undefined {
	return federatedIdentityOfUsername(username, options)?.providerId;
}

/**
 * {@link federatedProviderOfUsername}, with the IdP's own subject: the rest of
 * the username after `<ProviderName>_`. `undefined` when no configured
 * provider owns the username, or nothing follows the prefix.
 *
 * @internal
 */
export function federatedIdentityOfUsername(
	username: string,
	options: ResolvedAuthOptions,
): { providerId: string; sub: string } | undefined {
	const lower = username.toLowerCase();
	for (const { id, providerName } of cognitoFederatedProviders(options)) {
		const prefix = `${providerName.toLowerCase()}_`;
		if (lower.startsWith(prefix) && username.length > prefix.length) {
			return { providerId: id, sub: username.slice(prefix.length) };
		}
	}
	return undefined;
}

/**
 * Whether a pool username of the form `<ProviderName>_<id>` can be trusted to
 * name a Cognito-federated user for a token issued to `client`:
 * - the hosted-UI client signs in only federated users (no `COGNITO`
 *   provider), so always;
 * - an extra client may sign in password users too, so only on a pool that
 *   generates usernames (`signInWith` without `'username'`, and not an
 *   imported pool whose sign-in shape the options don't describe). On a
 *   username pool a password user could pick `Google_<someone's id>` and would
 *   otherwise be reported as that Google user.
 *
 * @internal
 */
export function usernameNamesProvider(client: BearerClientKind, options: ResolvedAuthOptions): boolean {
	if (client === 'hostedUi') return true;
	if (client !== 'extra' || options.userPool) return false;
	return resolveSignInMode(options.users?.signInWith).usernameAttributes.length > 0;
}

/**
 * The identity a verified Cognito **access token** represents — the same
 * `userId` / `username` / `userSub` a cookie session for that user has
 * (`identityOf` reads them from the ID token; the access token carries the
 * same `username` and `sub`). An access token carries no profile claims, so
 * `attributes` is empty; `groups` is the token's `cognito:groups` snapshot
 * (`requireRole` reads live groups instead). `null` without a `username` and
 * a `sub`.
 *
 * @internal
 */
export function poolBearerIdentity(
	claims: Record<string, unknown>,
	client: BearerClientKind,
	options: ResolvedAuthOptions,
): SessionIdentity | null {
	const username = stringClaim(claims, 'username');
	const userSub = stringClaim(claims, 'sub');
	if (!username || !userSub) return null;
	const rawGroups = claims['cognito:groups'];
	const groups = Array.isArray(rawGroups) ? rawGroups.filter((g): g is string => typeof g === 'string') : [];
	// An access token has no `identities` claim; the username carries the same
	// provider and subject (`<ProviderName>_<IdP user id>`). That reading is
	// trusted only where no password user can own such a username.
	const federated = usernameNamesProvider(client, options)
		? federatedIdentityOfUsername(username, options)
		: undefined;
	return {
		userId: username,
		username,
		userSub,
		groups,
		attributes: {},
		signInProvider: federated?.providerId ?? 'password',
		...(federated ? { federatedIdentity: federated } : {}),
		authTime: numberClaim(claims, 'auth_time') || numberClaim(claims, 'iat'),
		expiresAt: numberClaim(claims, 'exp') * 1000,
		// Nor the ID token's `*_verified` flags.
		verified: {},
	};
}
