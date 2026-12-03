// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// `--allow-failure <template>` for templates-e2e.mjs: the named template still
// runs, but its failure is reported as a warning instead of failing the suite.
// For a template known to be broken on main, in a non-required lane only
// (release-checks.yml). A named template that passes is reported too, so the
// flag is removed once it is fixed. No caller passes it by default.
// Tested by scripts/ci/_template-allow-failure.test.mjs.

/**
 * The templates named with `--allow-failure <name>` (repeatable) in `argv`.
 * @throws on a missing name or one that is not in `templates`, so a stale flag
 *   fails loudly instead of quietly allowing nothing.
 */
export function parseAllowFailure(argv, templates) {
	const known = new Set(templates);
	const allowed = new Set();
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] !== '--allow-failure') continue;
		const name = argv[i + 1];
		if (!name || name.startsWith('--')) throw new Error('--allow-failure needs a template name');
		if (!known.has(name)) throw new Error(`--allow-failure ${name}: no such template (have: ${templates.join(', ')})`);
		allowed.add(name);
		i++;
	}
	return allowed;
}

/**
 * Splits the suite's failures (entries like `nextjs` or `nextjs (synth
 * warnings)`) into the ones that fail it and the allowed ones, and lists the
 * allowed templates that passed.
 */
export function splitFailures(failed, allowed) {
	const templateOf = (entry) => entry.split(' ')[0];
	const blocking = failed.filter((entry) => !allowed.has(templateOf(entry)));
	const allowedFailures = failed.filter((entry) => allowed.has(templateOf(entry)));
	const failedTemplates = new Set(failed.map(templateOf));
	const passedButAllowed = [...allowed].filter((name) => !failedTemplates.has(name));
	return { blocking, allowedFailures, passedButAllowed };
}
