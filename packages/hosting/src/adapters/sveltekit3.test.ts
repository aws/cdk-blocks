// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// SvelteKit 3: the config lives in the app's Vite config. These run the real
// Vite 8, the oldest major SvelteKit 3 accepts, on an app whose `@sveltejs/kit`
// and `@sveltejs/adapter-node` are small stand-ins with the behavior the adapter
// depends on: the setup plugin's `api.options`, adapter Vite plugins taken
// inside the `sveltekit()` call, a server file that only those plugins emit,
// `@opentelemetry/api` in `ssr.external`, and dependencies left external unless
// an array in `ssr.noExternal` matches them.

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { SpawnSyncOptions } from 'node:child_process';
import { spawn } from './spawn.js';
import { sveltekitAdapter } from './sveltekit.js';
import { withBuildProfile } from './shared/build_profile.js';

const viteDir = ((): string | undefined => {
  try {
    return path.dirname(createRequire(import.meta.url).resolve('vite-8/package.json'));
  } catch {
    return undefined;
  }
})();

const FAKE_KIT = `
export async function sveltekit(config = {}) {
  const options = { appDir: '_app', ...config, paths: { base: '', ...config.paths } };
  const setup = {
    name: 'vite-plugin-sveltekit-setup',
    api: { options },
    config: () => ({ build: { ssr: 'server.js', outDir: '.svelte-kit' }, ssr: { external: ['@opentelemetry/api'] } }),
    async closeBundle() {
      await options.adapter?.adapt({ base: options.paths.base, appDir: options.appDir, compress: async () => ['robots.txt'] });
    },
  };
  return [setup, ...(options.adapter?.vite?.plugins?.post ?? [])];
}
`;

const FAKE_ADAPTER_NODE = `
import fs from 'node:fs';
export default () => ({
  name: '@sveltejs/adapter-node',
  async adapt(builder) {
    const client = 'build/client' + builder.base;
    fs.rmSync('build', { recursive: true, force: true });
    fs.mkdirSync(client + '/' + builder.appDir, { recursive: true });
    fs.mkdirSync('build/prerendered' + builder.base, { recursive: true });
    fs.writeFileSync(client + '/robots.txt', 'x');
    for (const file of await builder.compress(client)) fs.writeFileSync(client + '/' + file + '.gz', 'x');
    fs.writeFileSync('build/prerendered' + builder.base + '/about.html', 'about');
    fs.cpSync('.svelte-kit', 'build/server', { recursive: true });
    fs.writeFileSync('build/index.js', "import './server/server.js';\\nimport './server/adapter-entry.js';");
  },
  vite: { plugins: { post: [{
    name: 'bundle-runtime',
    config(config) {
      const rules = Array.isArray(config.ssr?.noExternal) ? config.ssr.noExternal : [];
      const external = ['dep-a'].filter((dep) => !rules.some((rule) => (typeof rule === 'string' ? rule === dep : rule.test(dep))));
      return { ssr: { external, noExternal: true } };
    },
    generateBundle() {
      this.emitFile({ type: 'prebuilt-chunk', fileName: 'adapter-entry.js', code: 'export {};' });
    },
  }] } },
});
`;

const NODE_ADAPTER = "import adapter from '@sveltejs/adapter-node';\n";
const AUTO_ADAPTER = "import adapter from '@sveltejs/adapter-auto';\n";

void describe('sveltekitAdapter — SvelteKit 3', { skip: viteDir ? false : 'vite is not installed' }, () => {
  let tmp: string;

  const write = (rel: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), content);
  };
  const installPackage = (name: string, version: string, source: string, exports: unknown = { '.': { import: './index.js' } }): void => {
    write(`node_modules/${name}/package.json`, JSON.stringify({ name, version, type: 'module', exports }));
    write(`node_modules/${name}/index.js`, source);
  };
  const viteConfig = (options: string, imports = ''): void =>
    write(
      'vite.config.js',
      `${imports}import { sveltekit } from '@sveltejs/kit/vite';\nexport default async ({ command }) => ({ plugins: [command === 'build' && sveltekit(${options})] });\n`,
    );
  /** The files the user owns: everything outside node_modules and the build's output. */
  const userFiles = (): Record<string, string> =>
    Object.fromEntries(
      fs
        .readdirSync(tmp, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => [entry.name, fs.readFileSync(path.join(tmp, entry.name), 'utf-8')]),
    );
  /**
   * Run the app's `vite build` with its output kept off this file's stdout, which carries the test results.
   * `script` is what the build script does first; it returns the variables that it sets.
   */
  const quietBuilds = (command = ['build'], script: () => NodeJS.ProcessEnv = () => ({})): void => {
    mock.method(spawn, 'sync', (_bin: string, _args: readonly string[], options: SpawnSyncOptions) => {
      const env = { ...options.env, ...script() };
      realSpawn(process.execPath, [path.join(tmp, 'node_modules/vite/bin/vite.js'), ...command], { ...options, env, stdio: 'ignore' });
    });
  };
  const realSpawn = spawn.sync;
  const build = (): ReturnType<typeof sveltekitAdapter> => sveltekitAdapter({ projectDir: tmp });

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sveltekit3-')));
    write('package.json', JSON.stringify({ name: 'kit3', type: 'module', dependencies: { 'dep-a': '*' }, scripts: { build: 'vite build' } }));
    write('server.js', "import { value } from 'dep-a';\nconsole.log(value);\n");
    installPackage('@sveltejs/kit', '3.7.0', FAKE_KIT, { './package.json': './package.json', './vite': './index.js' });
    installPackage('@sveltejs/adapter-node', '6.0.8', FAKE_ADAPTER_NODE);
    installPackage('@sveltejs/adapter-auto', '8.0.1', "export default () => ({ name: '@sveltejs/adapter-auto', adapt() {} });\n");
    installPackage('dep-a', '1.0.0', "export const value = 'from-dep-a';\n");
    // Not a link to `vite-8`: the preload recognizes Vite by the real path `vite/bin/vite.js`.
    const viteUrl = pathToFileURL(viteDir ?? '').href;
    installPackage('vite', '8.0.0', `export * from '${viteUrl}/dist/node/index.js';\n`);
    write('node_modules/vite/bin/vite.js', `import '${viteUrl}/bin/vite.js';\n`);
  });
  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (const [what, options, imports] of [
    ['adapter-auto, as `sv create` scaffolds', '{ adapter: adapter() }', AUTO_ADAPTER],
    ['no adapter', '{}', ''],
    ['adapter-node', '{ adapter: adapter() }', NODE_ADAPTER],
  ] as const) {
    void it(`builds an app with ${what} on adapter-node, with its dependencies bundled and its files untouched`, () => {
      viteConfig(options, imports);
      const before = userFiles();
      quietBuilds();
      const manifest = build();
      const server = fs.readFileSync(path.join(tmp, 'build/server/server.js'), 'utf-8');
      assert.ok(server.includes('from-dep-a'), 'dep-a is bundled');
      assert.deepEqual(userFiles(), before);
      assert.ok(!fs.existsSync(path.join(tmp, 'build/client/robots.txt.gz')), 'no compressed copies are written');
      assert.equal(manifest.routes.at(-1)?.target, 'default');
    });
  }

  void it('reads appDir and paths.base from a config function, and publishes the files nested under the base', () => {
    viteConfig("{ appDir: '_sk', paths: { base: '/docs' } }");
    quietBuilds();
    const manifest = build();
    assert.equal(manifest.basePath, '/docs');
    assert.equal(manifest.staticAssets.directory, path.join(tmp, 'build/client/docs'));
    assert.deepEqual(manifest.staticAssets.immutablePaths, ['_sk/immutable/*']);
    assert.ok(fs.existsSync(path.join(tmp, 'build/client/docs/about/index.html')));
    assert.deepEqual(
      manifest.routes.filter((r) => ['/_sk/env.js', '/_sk/*', '/about'].includes(r.pattern)).map((r) => [r.pattern, r.target]),
      [['/_sk/env.js', 'default'], ['/_sk/*', 'static'], ['/about', 'static']],
    );
  });

  void it('uses the config of the mode that the build command sets', () => {
    write(
      'vite.config.js',
      "import { sveltekit } from '@sveltejs/kit/vite';\nexport default ({ mode }) => ({ plugins: [sveltekit({ paths: { base: '/' + mode } })] });\n",
    );
    quietBuilds(['build', '--mode', 'staging']);
    assert.equal(build().basePath, '/staging');
  });

  void it('builds an app whose config needs a file that the build script writes', () => {
    viteConfig('{ paths: { base } }', "import { base } from './generated.js';\n");
    quietBuilds(['build'], () => {
      write('generated.js', "export const base = '/generated';\n");
      return {};
    });
    assert.equal(build().basePath, '/generated');
  });

  void it('builds an app whose config picks adapter-node from a variable that the build script sets', () => {
    viteConfig("{ adapter: process.env.TARGET === 'node' ? adapter() : { name: 'other', adapt() {} } }", NODE_ADAPTER);
    quietBuilds(['build'], () => ({ TARGET: 'node' }));
    assert.equal(build().routes.at(-1)?.target, 'default');
  });

  void it('throws the load error, and deploys no older build/, when the build reports no config either', () => {
    write('vite.config.js', "throw new Error('expected by this test');\n");
    write('build/index.js', '// older build');
    write('build/client/robots.txt', 'x');
    mock.method(spawn, 'sync', () => {});
    assert.throws(build, /SvelteKitConfigLoadError/);
  });

  /** The server loads `@opentelemetry/api`, which SvelteKit lists in `ssr.external`. */
  const useOpenTelemetry = (): void => {
    installPackage('@opentelemetry/api', '1.9.0', "export const trace = 'from-otel-api';\n");
    write('server.js', "import { trace } from '@opentelemetry/api';\nconsole.log(trace);\n");
  };

  void it('bundles the @opentelemetry/api that SvelteKit keeps external', () => {
    viteConfig('{}');
    useOpenTelemetry();
    quietBuilds();
    build();
    assert.ok(fs.readFileSync(path.join(tmp, 'build/server/server.js'), 'utf-8').includes('from-otel-api'));
  });

  void it("names a package that the app's own config keeps external", () => {
    write(
      'vite.config.js',
      "import { sveltekit } from '@sveltejs/kit/vite';\nexport default { ssr: { external: ['@opentelemetry/api'] }, plugins: [sveltekit()] };\n",
    );
    useOpenTelemetry();
    quietBuilds();
    assert.throws(build, (err: Error) => err.name === 'SvelteKitUnbundledDependencyError' && err.message.includes('@opentelemetry/api'));
  });

  void it('bundles the dependencies when plugins of the app set ssr.noExternal to true', () => {
    write(
      'vite.config.js',
      "import { sveltekit } from '@sveltejs/kit/vite';\nconst all = () => ({ ssr: { noExternal: true } });\n" +
        "export default { plugins: [{ name: 'a', enforce: 'pre', config: all }, { name: 'b', config: all }, sveltekit()] };\n",
    );
    quietBuilds();
    build();
    assert.ok(fs.readFileSync(path.join(tmp, 'build/server/server.js'), 'utf-8').includes('from-dep-a'));
  });

  void it('warns about a native package that the server loads per platform, and still deploys', () => {
    viteConfig('{}');
    write(
      'server.js',
      "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\n" +
        "const __require = load;\n__require(`@libsql/${process.platform}-${process.arch}`);\n",
    );
    quietBuilds();
    const { warnings } = build();
    assert.deepEqual(warnings?.map(({ id }) => id), ['@aws-cdk-blocks/hosting:SvelteKitNativePackage']);
    assert.match(warnings?.[0]?.message ?? '', /@libsql\/\* \(in build\/server\/server\.js\)/);
  });

  void it('refuses another adapter without running it', () => {
    viteConfig("{ adapter: { name: 'svelte-adapter-bun', adapt() { throw new Error('ran'); } } }");
    quietBuilds();
    assert.throws(build, (err: Error) => err.name === 'SvelteKitIncompatibleAdapterError' && err.message.includes('svelte-adapter-bun'));
  });

  void it('refuses another adapter that only the mode of the build command selects', () => {
    write(
      'vite.config.js',
      `${NODE_ADAPTER}import { sveltekit } from '@sveltejs/kit/vite';\n` +
        "export default ({ mode }) => ({ plugins: [sveltekit({ adapter: mode === 'staging' ? { name: 'svelte-adapter-bun', adapt() {} } : adapter() })] });\n",
    );
    write('build/index.js', '// older build');
    write('build/client/robots.txt', 'x');
    quietBuilds(['build', '--mode', 'staging']);
    assert.throws(build, (err: Error) => err.name === 'SvelteKitIncompatibleAdapterError' && err.message.includes('svelte-adapter-bun'));
  });

  void it('does not deploy an older build/ when the build command bypasses the wiring', () => {
    viteConfig('{ adapter: adapter() }', AUTO_ADAPTER);
    write('build/index.js', '// older build');
    write('build/client/robots.txt', 'x');
    mock.method(spawn, 'sync', () => {});
    assert.throws(build, (err: Error & { resolution?: string }) => {
      assert.equal(err.name, 'SvelteKitAdapterNotWiredError');
      assert.match(err.resolution ?? '', /npm install --save-dev @sveltejs\/adapter-node@\^6/);
      assert.match(err.resolution ?? '', /sets NODE_OPTIONS itself/);
      assert.match(err.resolution ?? '', /bun --bun/);
      return true;
    });
  });

  void it('keeps the compressed files of a reused build, which its server expects', () => {
    viteConfig('{ adapter: adapter() }', NODE_ADAPTER);
    write('build/index.js', '');
    write('build/client/robots.txt', 'x');
    write('build/client/robots.txt.gz', 'x');
    sveltekitAdapter({ projectDir: tmp, skipBuild: true });
    assert.ok(fs.existsSync(path.join(tmp, 'build/client/robots.txt.gz')));
  });

  void it('fails a deploy whose Vite config does not load, but not a destroy', (t) => {
    write('vite.config.js', "throw new Error('expected by this test');\n");
    write('build/index.js', '');
    write('build/client/robots.txt', 'x');
    t.diagnostic('the config error below is expected');
    assert.throws(() => sveltekitAdapter({ projectDir: tmp, skipBuild: true }), /SvelteKitConfigLoadError/);
    assert.doesNotThrow(() => withBuildProfile({ reuseBuild: 'if-present' }, build));
  });

  void it('fails when the Vite config has no sveltekit() plugin', () => {
    write('vite.config.js', 'export default {};\n');
    assert.throws(build, /SvelteKitConfigNotFoundError/);
  });
});
