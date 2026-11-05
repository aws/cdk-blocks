// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLATFORM_APP_DOMAIN, PLATFORM_CONFIG_FILES } from './hosting-platform.js';
const CONFIG_FILE = PLATFORM_CONFIG_FILES[0];
const DOMAIN = PLATFORM_APP_DOMAIN;

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(__dirname, '../templates/external-hosting/cdk-blocks');
// Node strips types from .ts imports, so the shipped platform.ts is tested as-is.
const platform = await import(pathToFileURL(join(TEMPLATE, 'platform.ts')).href);

const LEADER = `https://production-abcd--my-site.${DOMAIN}`;
const PER_DEPLOYMENT = `https://qn83a8ioqp--my-site.${DOMAIN}`;

describe('external hosting CORS for the API', () => {
  it('the API allows CORS from both platform URL shapes and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-cors-'));
    try {
      writeFileSync(join(dir, CONFIG_FILE), '{ "name": "my-site" }\n');
      process.env.BLOCKS_PLATFORM_APP_HOST = `my-site.${DOMAIN}`;
      const patterns: RegExp[] = platform.platformAllowedOrigins(dir).map((p: string) => new RegExp(p));
      delete process.env.BLOCKS_PLATFORM_APP_HOST;
      // No host yet: one pattern that matches no site, never an empty list (which turns the check off).
      assert.deepStrictEqual(platform.platformAllowedOrigins(dir), [platform.NO_SITE_ORIGIN], 'no origins from a guessed host');
      assert.ok(!new RegExp(platform.NO_SITE_ORIGIN).test(`https://my-site.${DOMAIN}`));
      const allowed = (o: string) => patterns.some((r) => r.test(o));
      assert.ok(allowed(LEADER));
      assert.ok(allowed(PER_DEPLOYMENT));
      assert.ok(allowed(`https://my-site.${DOMAIN}`));
      assert.ok(!allowed(`https://qn83a8ioqp--other-app.${DOMAIN}`));
      assert.ok(!allowed(`${LEADER}.evil.example`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('external hosting CORS origin pattern', () => {
  const matches = (app: string, origin: string, envs?: string[]) =>
    platform.platformOriginPatterns(`${app}.${DOMAIN}`, envs).some((p: string) => new RegExp(p).test(origin));

  it('matches every platform URL shape seen live', () => {
    for (const origin of [
      `https://blocks-pkce-scratch.${DOMAIN}`, // production leader (no label)
      `https://n5cm1o5a4d--blocks-pkce-scratch.${DOMAIN}`, // deployment id
      `https://preview-csw5--blocks-pkce-scratch.${DOMAIN}`, // preview leader
      `https://production-ab12--blocks-pkce-scratch.${DOMAIN}`, // env leader, other env
    ]) {
      assert.ok(matches('blocks-pkce-scratch', origin), origin);
    }
    assert.ok(matches('blocks-pkce-scratch', `https://staging-eu-x9z0--blocks-pkce-scratch.${DOMAIN}`, ['staging-eu']), 'env name with a hyphen');
    assert.ok(!matches('blocks-pkce-scratch', `https://staging-x9z0--blocks-pkce-scratch.${DOMAIN}`), 'only the stack environments');
  });

  it('passes the core origin-pattern check (no nested quantifiers)', async () => {
    // The check BlocksStack runs on defaults.allowedOrigins (not a public export).
    const { validateAllowedOrigins } = await import(pathToFileURL(join(__dirname, '../../core/dist/cors.js')).href);
    const patterns = platform.platformOriginPatterns(`a-b.${DOMAIN}`, ['production', 'preview', 'staging-eu']);
    assert.doesNotThrow(() => validateAllowedOrigins(patterns));
  });

  it('keeps app `a` and app `x--a` apart in both directions', () => {
    const aUrls = [`https://a.${DOMAIN}`, `https://n5cm1o5a4d--a.${DOMAIN}`, `https://preview-csw5--a.${DOMAIN}`];
    const xaUrls = [`https://x--a.${DOMAIN}`, `https://n5cm1o5a4d--x--a.${DOMAIN}`, `https://preview-csw5--x--a.${DOMAIN}`];
    for (const u of aUrls) {
      assert.ok(matches('a', u), `a accepts its own ${u}`);
      assert.ok(!matches('x--a', u), `x--a rejects ${u}`);
    }
    for (const u of xaUrls) {
      assert.ok(matches('x--a', u), `x--a accepts its own ${u}`);
      assert.ok(!matches('a', u), `a rejects ${u}`);
    }
  });

  it('rejects labels outside the two shapes, other hosts and other schemes', () => {
    for (const origin of [
      `https://preview--csw5--a.${DOMAIN}`, // `--` inside the label
      `https://n5cm1o5a4--a.${DOMAIN}`, // 9-char id
      `https://n5cm1o5a4dx--a.${DOMAIN}`, // 11-char id
      `https://preview-csw--a.${DOMAIN}`, // 3-char env suffix
      `https://-csw5--a.${DOMAIN}`,
      `https://N5CM1O5A4D--a.${DOMAIN}`,
      `http://a.${DOMAIN}`,
      `https://a.${DOMAIN}.evil.example`,
      `https://a.${DOMAIN}:8443`,
      `https://evil.example/a.${DOMAIN}`,
      `https://ba.${DOMAIN}`,
    ]) {
      assert.ok(!matches('a', origin), origin);
    }
  });

  it('has no comma, so it survives the comma-joined CORS env var', () => {
    assert.ok(platform.platformOriginPatterns(`my-site.${DOMAIN}`).every((p: string) => !p.includes(',')));
  });
});

describe('external hosting CORS origins: app name and extra origins', () => {
  function appDir(jsonc: string, config?: object): string {
    const dir = mkdtempSync(join(tmpdir(), 'platform-origins-'));
    writeFileSync(join(dir, CONFIG_FILE), jsonc);
    if (config) {
      mkdirSync(join(dir, '.cdk-blocks'));
      writeFileSync(join(dir, '.cdk-blocks', 'config.json'), JSON.stringify(config));
    }
    return dir;
  }

  it('reads the top-level name from JSONC, not a commented or nested one', () => {
    const dir = appDir('// "name": "commented"\n{\n  "env": { "production": { "name": "nested" } },\n  "name": "real-app", /* "name": "x" */\n}\n');
    try {
      assert.strictEqual(platform.readPlatformAppName(dir), 'real-app');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps extraCorsOrigins from .cdk-blocks/config.json and adds the custom domains npm run deploy passes in', () => {
    const custom = '^https://app\\.example\\.com$';
    const envOnly = '^https://other\\.example\\.com$';
    const dir = appDir('{ "name": "my-site" }', { stackId: 'x', extraCorsOrigins: [custom] });
    const saved = process.env.BLOCKS_EXTRA_CORS_ORIGINS;
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (m: unknown) => { warnings.push(String(m)); };
    try {
      delete process.env.BLOCKS_EXTRA_CORS_ORIGINS;
      const committed = platform.platformAllowedOrigins(dir);
      assert.ok(committed.includes(custom), 'the committed origin is kept');

      // npm run deploy sets the env's custom domains (read from the CLI) here.
      process.env.BLOCKS_EXTRA_CORS_ORIGINS = `${custom},${envOnly}`;
      const withDomains = platform.platformAllowedOrigins(dir);
      assert.strictEqual(withDomains.filter((p: string) => p === custom).length, 1, 'no duplicates');
      assert.ok(withDomains.includes(envOnly));
      assert.deepStrictEqual(warnings, [], 'no warning: npm run deploy passes them on every deploy');
    } finally {
      console.warn = warn;
      if (saved === undefined) delete process.env.BLOCKS_EXTRA_CORS_ORIGINS; else process.env.BLOCKS_EXTRA_CORS_ORIGINS = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('external hosting app host from npm run deploy', () => {
  function withHost<T>(host: string | undefined, fn: () => T): T {
    const saved = process.env.BLOCKS_PLATFORM_APP_HOST;
    if (host === undefined) delete process.env.BLOCKS_PLATFORM_APP_HOST; else process.env.BLOCKS_PLATFORM_APP_HOST = host;
    try { return fn(); } finally {
      if (saved === undefined) delete process.env.BLOCKS_PLATFORM_APP_HOST; else process.env.BLOCKS_PLATFORM_APP_HOST = saved;
    }
  }

  it('uses the host the platform reports (a suffixed one too) for the API, the buckets and the public origin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-host-'));
    try {
      writeFileSync(join(dir, CONFIG_FILE), '{ "name": "my-app" }\n');
      const host = `my-app-a1b2c3.${DOMAIN}`;
      withHost(host, () => {
        assert.strictEqual(platform.platformAppHost(dir), host);
        const patterns: RegExp[] = platform.platformAllowedOrigins(dir).map((p: string) => new RegExp(p));
        const allowed = (o: string) => patterns.some((r) => r.test(o));
        assert.ok(allowed(`https://${host}`));
        assert.ok(allowed(`https://preview-ab12--${host}`));
        assert.ok(allowed(`https://k3x9w2q7mz--${host}`));
        assert.ok(!allowed(`https://my-app.${DOMAIN}`), 'not the guessed host');
        assert.deepStrictEqual(platform.platformBucketOrigins(dir), [`https://${host}`, `https://*--${host}`]);
      });
      withHost(undefined, () => {
        assert.strictEqual(platform.platformAppHost(dir), undefined, 'never guessed from the app name');
        assert.strictEqual(platform.platformPublicOrigin(dir, { production: true }), undefined);
      });
      withHost('my-app.example.com', () => assert.throws(() => platform.platformAppHost(dir), /must be a host on/));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('external hosting committed publicOrigin', () => {
  it('is used only for the production stack', () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-committed-origin-'));
    const saved = process.env.BLOCKS_PUBLIC_ORIGIN;
    try {
      writeFileSync(join(dir, CONFIG_FILE), '{ "name": "my-site" }\n');
      mkdirSync(join(dir, '.cdk-blocks'));
      writeFileSync(join(dir, '.cdk-blocks', 'config.json'), JSON.stringify({ stackId: 'x', publicOrigin: 'https://www.example.com' }));
      delete process.env.BLOCKS_PUBLIC_ORIGIN;
      assert.strictEqual(platform.platformPublicOrigin(dir, { production: true }), 'https://www.example.com');
      assert.strictEqual(platform.platformPublicOrigin(dir, { production: false }), undefined, 'never a preview or sandbox callback');
      process.env.BLOCKS_PUBLIC_ORIGIN = `https://preview-ab12--my-site.${DOMAIN}`;
      assert.strictEqual(platform.platformPublicOrigin(dir, { production: false }), `https://preview-ab12--my-site.${DOMAIN}`);
    } finally {
      if (saved === undefined) delete process.env.BLOCKS_PUBLIC_ORIGIN; else process.env.BLOCKS_PUBLIC_ORIGIN = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
