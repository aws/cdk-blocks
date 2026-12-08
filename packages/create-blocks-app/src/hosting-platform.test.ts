// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OVERLAY_TEMPLATE, PLATFORM_NAME, PLATFORM_CONFIG_FILES, withExistingApp } from './hosting-platform.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, '..');
const TEMPLATE = join(PKG_ROOT, 'templates', OVERLAY_TEMPLATE);

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe('Amplify platform constants', () => {
  it('the template copy in cdk-blocks/platform-constants.mjs matches src/hosting-platform.ts', async () => {
    const t = await import(pathToFileURL(join(TEMPLATE, 'cdk-blocks', 'platform-constants.mjs')).href);
    assert.strictEqual(t.PLATFORM_NAME, PLATFORM_NAME);
    assert.deepStrictEqual(t.CONFIG_FILES, [...PLATFORM_CONFIG_FILES]);
  });

  it('an existing app gets existingApp: true on the scaffolded AmplifyHosting, and a new one does not', () => {
    const src = readFileSync(join(TEMPLATE, 'cdk-blocks', 'index.cdk.ts'), 'utf-8');
    assert.doesNotMatch(src, /existingApp/);
    const existing = withExistingApp(src);
    assert.match(existing, /new AmplifyHosting\(blocksStack, 'Hosting', \{[^}]*environment: amplifyEnv,\n[^}]*existingApp: true,\n  \}\);/);
    assert.throws(() => withExistingApp('no anchor'), /no AmplifyHosting environment line/);
  });

  // Names the platform no longer uses, which no shipped file may use,
  // including the two constants modules. They are stored reversed so that this
  // file passes its own check and a grep of the repo for them finds nothing.
  const r = (t: string) => [...t].reverse().join('');
  const RETIRED_NAMES = ['agemo', '3neg', 'robrah'].map(r);
  // A domain from an early draft of the platform's docs, never issued.
  const RETIRED_DOMAIN = r('swa.3negyfilpma');

  // A name matches in any case and with any run of separators between its
  // characters (spaces, dashes, dots, underscores; see the probes). A letter or
  // digit right before it is not a match (ordinary words can contain one), and
  // camelCase starts a new word. Anything may follow, so joined forms (the name
  // then more letters, a plural, digits) are caught. The released names contain
  // the second name right after `amplify` (`aws amplifygen3`,
  // `@aws-amplifygen3/...`, "AWS Amplify (Amplify Gen 3)" in the public guide),
  // so a match there is allowed, with no separator or any run of spaces,
  // underscores, hyphens and an opening parenthesis in between.
  const words = (line: string) => line.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  const retiredName = (name: string) => {
    const body = [...name].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^a-z0-9]*');
    const afterAmplify = name === RETIRED_NAMES[1] ? '(?<!amplify[ _(-]*)' : '';
    return new RegExp(`(?<![a-z0-9])${afterAmplify}${body}`);
  };
  const matchers = [
    ...RETIRED_NAMES.map((name) => { const re = retiredName(name); return (line: string) => re.test(words(line)); }),
    (line: string) => line.toLowerCase().includes(RETIRED_DOMAIN),
  ];
  const names = (line: string) => matchers.some((m) => m(line));

  it('the name check catches every spelling, and not the released names', () => {
    // Written backwards so that this file passes its own check.
    const caught = ['1 = TSOH_AGEMO tsnoc', ')(tcejorPagemOsi', 'scod agemo ees //', '3 neG ', 'gifnoc 3-neg', '3neg', 'robraH //', 'ROBRAH', 'sagemo', 'sagemO', '2agemo', 'srobrah', 'sgnirts 3neg', 'cnosjagemo', 'ILCAGEMO', 'agem  o', 'agem_-o', 'tsoh3neg', 'retsamrobrah eht', 'ppa.swa.3negyfilpma.x//:sptth'];
    for (const probe of caught.map(r)) {
      assert.ok(names(probe), probe);
    }
    const allowed = [
      'aws amplifygen3 deploy --env production',
      'npx @aws-amplifygen3/adapter-nextjs',
      'AWS Amplify (Amplify Gen 3) and Amplify Hosting compared',
      'isAmplifyGen3Project, amplify-gen-3',
      'an Amplify app with amplify.jsonc, at https://my-app.amplify.app',
      'Amplify Gen 2 backend',
      r('x3 negoc ,semit 3 neger'),
      'from (e.g. a file)',
      r('robrahaes a'),
      // Any separator run, or none, after `amplify`.
      ...['3neg yfilpma', '3neg_yfilpma', '3neg--yfilpma', '3 neG   yfilpmA', '3-neg_ yfilpma', ')3 neG( yfilpmA', ')3neg( yfilpma'].map(r),
    ];
    for (const line of allowed) {
      assert.ok(!names(line), line);
    }
  });

  it('no shipped file or changeset uses a name the platform no longer uses', () => {
    const changesets = join(PKG_ROOT, '..', '..', '.changeset');
    const shipped = [
      ...filesUnder(TEMPLATE),
      ...filesUnder(join(PKG_ROOT, 'src')),
      ...filesUnder(join(PKG_ROOT, 'test-fixtures')),
      join(PKG_ROOT, 'README.md'),
      ...readdirSync(changesets).filter((f) => f.endsWith('.md')).map((f) => join(changesets, f)),
    ];
    const hits = shipped
      .flatMap((file) => readFileSync(file, 'utf-8').split('\n').map((line, i) => ({ file, line, n: i + 1 })))
      .filter(({ line }) => names(line))
      .map(({ file, n }) => `${file.slice(PKG_ROOT.length + 1)}:${n}`);
    assert.deepStrictEqual(hits, []);
  });

});
