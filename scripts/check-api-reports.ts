// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Applies the rules of api-report-rules.ts to every `packages/<name>/API.md`.
 * `npm run check:api` (scripts/check-api-fresh.mjs) runs it after it has
 * regenerated the reports and checked that none was stale.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { apiReportProblems, apiReportWarnings, exceptionsWithoutReport } from "./api-report-rules.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PACKAGES_DIR = join(ROOT, "packages");

const labels = readdirSync(PACKAGES_DIR, { withFileTypes: true })
	.filter((d) => d.isDirectory())
	.flatMap((d) =>
		readdirSync(join(PACKAGES_DIR, d.name))
			.filter((f) => /^API(-\w+)?\.md$/.test(f))
			.map((f) => `packages/${d.name}/${f}`),
	);

const errors = exceptionsWithoutReport(labels);
const warnings: string[] = [];

for (const label of labels) {
	const content = readFileSync(join(ROOT, label), "utf-8");
	errors.push(...apiReportProblems(label, content));
	warnings.push(...apiReportWarnings(label, content));
}

if (warnings.length > 0) {
	console.warn(
		`\n⚠️  Warnings in API reports (non-blocking):\n${warnings.map((w) => `   • ${w}`).join("\n")}\n`,
	);
}

if (errors.length > 0) {
	console.error(
		`\n❌ Problems found in API reports:\n${errors.map((e) => `   • ${e}`).join("\n")}\n`,
	);
	process.exit(1);
}

console.log("✓ All API reports are up-to-date.");
