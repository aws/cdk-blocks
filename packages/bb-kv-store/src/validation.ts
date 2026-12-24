// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { blocksError, KVStoreErrors, KVStoreMessages } from './errors.js';

/** The characters DynamoDB allows in an index name. */
const INDEX_NAME_CHARACTERS = /^[a-zA-Z0-9_.-]*$/;
const INDEX_NAME_MIN_LENGTH = 3;
const INDEX_NAME_MAX_LENGTH = 255;

/**
 * Check the names of the declared indexes against the DynamoDB naming rules:
 * 3 to 255 characters, each a letter, a digit, `_`, `-` or `.`. See
 * https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.NamingRulesDataTypes.html
 *
 * `resolveKeyModel` calls this, and the local, AWS and CDK constructors all
 * build their key model with it, so a name that DynamoDB rejects fails locally
 * and at synth, not minutes into a deploy.
 *
 * @param indexes The declared indexes, keyed by index name.
 * @param store The `fullId` of the store, named in the error.
 * @throws {KVStoreErrors.InvalidQuery} If an index name breaks a rule.
 */
export function validateIndexNames(indexes: Record<string, unknown>, store: string): void {
	for (const name of Object.keys(indexes)) {
		const problem = indexNameProblem(name);
		if (problem)
			throw blocksError(KVStoreErrors.InvalidQuery, KVStoreMessages.indexNameInvalid(store, name, problem));
	}
}

/** What is wrong with an index name, or `undefined` when DynamoDB accepts it. */
function indexNameProblem(name: string): string | undefined {
	if (name.length < INDEX_NAME_MIN_LENGTH || name.length > INDEX_NAME_MAX_LENGTH) {
		return `it has ${name.length} character${name.length === 1 ? '' : 's'}`;
	}
	if (!INDEX_NAME_CHARACTERS.test(name)) {
		const bad = [...name].find((ch) => !INDEX_NAME_CHARACTERS.test(ch));
		return `it contains ${JSON.stringify(bad)}`;
	}
	return undefined;
}
