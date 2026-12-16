// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The kubectl layer is an optional peer dependency: an app without it gets an
 * install hint at synth, and any other load failure keeps its own error.
 */
import assert from 'node:assert';
import { describe, test } from 'node:test';
import { KUBECTL_LAYER_PACKAGE, loadKubectlLayer } from './kubectl-layer.js';

/** A `require` failure shaped like Node's for the given module id. */
function notFound(id: string): Error {
	return Object.assign(new Error(`Cannot find module '${id}'\nRequire stack:\n- /app/index.js`), {
		code: 'MODULE_NOT_FOUND',
	});
}

describe('loadKubectlLayer', () => {
	test('loads the installed layer class', () => {
		assert.strictEqual(typeof loadKubectlLayer(), 'function');
	});

	test('names the install command when the layer package is missing', () => {
		assert.throws(
			() =>
				loadKubectlLayer(() => {
					throw notFound(KUBECTL_LAYER_PACKAGE);
				}),
			(e: Error) => e.message.includes(`npm install --save-dev ${KUBECTL_LAYER_PACKAGE}`) && e.cause !== undefined,
		);
	});

	test("keeps the error of a module the layer itself can't load", () => {
		const inner = notFound('some-layer-dependency');
		assert.throws(
			() =>
				loadKubectlLayer(() => {
					throw inner;
				}),
			(e) => e === inner,
		);
	});
});
