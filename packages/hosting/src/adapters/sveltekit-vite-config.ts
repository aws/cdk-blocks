// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * SvelteKit 3 has its config in the `sveltekit({ … })` call of the app's Vite
 * config, which can be a function and can import anything, so only Vite can
 * evaluate it. SvelteKit's own CLI reads the validated config from the
 * resolved Vite config, at `api.options` of its setup plugin; so does this.
 */
import { spawnSync } from 'node:child_process';
import { HostingError } from '../hosting_error.js';
import { appBuildEnv } from './shared/app_build_env.js';

/** The plugin whose `api.options` is SvelteKit 3's validated config. */
export const SVELTEKIT_SETUP_PLUGIN_NAME = 'vite-plugin-sveltekit-setup';

/** What the adapter needs from a SvelteKit 3 config. */
export type SvelteKitViteConfig = {
  /** The configured adapter's `name`, `null` when none is configured. */
  adapter: string | null;
  appDir: string;
  base: string;
};

const RESULT_FD = 3;

const RESOLVE_CONFIG_SOURCE = `
import { writeSync } from 'node:fs';
import { resolveConfig } from 'vite';
const { plugins } = await resolveConfig({}, 'build', 'production', 'production');
const options = plugins.find((p) => p.name === '${SVELTEKIT_SETUP_PLUGIN_NAME}')?.api?.options;
writeSync(${RESULT_FD}, JSON.stringify(options
  ? { adapter: options.adapter?.name ?? null, appDir: options.appDir, base: options.paths.base }
  : null));
process.exit(0);
`;

/**
 * Resolve the Vite config in the project directory as `vite build` does and
 * return SvelteKit's part of it. Writes nothing. Runs in a child process: the
 * adapter is synchronous, Vite is the app's own, and a config can keep handles
 * open.
 * @param projectDir - absolute path to the SvelteKit project root
 */
export const readSvelteKitViteConfig = (projectDir: string): SvelteKitViteConfig => {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', RESOLVE_CONFIG_SOURCE], {
    cwd: projectDir,
    env: appBuildEnv(),
    encoding: 'utf-8',
    // A config's own console output must not land in the synth's stdout.
    stdio: ['ignore', 2, 2, 'pipe'],
  });
  if (result.error || result.status !== 0) {
    throw new HostingError(
      'SvelteKitConfigLoadError',
      {
        message: `Vite could not load the config of the SvelteKit app in ${projectDir}.`,
        resolution:
          'See the error above. Check that the dependencies are installed and that `vite build` loads your Vite config. ' +
          'If the config needs a variable or a file from your build script, the script has to run `vite build` on Node.js ' +
          'with the NODE_OPTIONS it is given; when a finished build is reused, set the variable for the deploy too.',
      },
      result.error,
    );
  }
  const config = JSON.parse(result.output[RESULT_FD] || 'null') as SvelteKitViteConfig | null;
  if (!config) {
    throw new HostingError('SvelteKitConfigNotFoundError', {
      message: `The Vite config in ${projectDir} has no sveltekit() plugin.`,
      resolution:
        'SvelteKit 3 takes its config from the `sveltekit({ … })` call in `plugins` of the vite.config file in the ' +
        'project root. Add it there, also when your build script names another config with `--config`.',
    });
  }
  return config;
};
