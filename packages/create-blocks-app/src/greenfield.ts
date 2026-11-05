// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Pieces of `create-blocks-app <dir> --host <platform>`: a new Next.js app, hosted
 * on the platform, with a CDK Blocks backend. The app is created exactly the way
 * a developer gets there by hand (create-next-app, then the platform's config
 * file, then the external-hosting overlay), so both paths end in the same files. The overlay itself is applied by index.ts through the same
 * function the detected-project path uses.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { PLATFORM_CONFIG_FILES, PLATFORM_NAME, platformAppConfig } from './hosting-platform.js';
import { printTwoStepDeploy } from './two-step.js';

/** What creates the Next.js app. Same command a developer runs by hand. */
export const CREATE_NEXT_APP_PACKAGE = 'create-next-app@latest';
export const CREATE_NEXT_APP_ARGS = ['--yes', '--use-npm'];

/**
 * Path to a script that stands in for create-next-app (run with node, same
 * arguments). For tests and offline use only.
 */
export const CREATE_NEXT_APP_SCRIPT_ENV = 'BLOCKS_CREATE_NEXT_APP_SCRIPT';

export class GreenfieldError extends Error {}

/**
 * App names the platform and the CORS pattern both accept: lowercase letters,
 * digits and single hyphens, 1 to 40 characters. `--` is refused because the
 * platform uses it to separate a URL label from the app name.
 */
const APP_NAME = /^[a-z0-9](?:[a-z0-9]|-(?!-)){0,38}[a-z0-9]$|^[a-z0-9]$/;

export function checkAppName(name: string): void {
  if (!APP_NAME.test(name)) {
    throw new GreenfieldError(
      `"${name}" can't be the app name (the directory name is used). Use 1 to 40 lowercase letters, digits ` +
      'and single hyphens, starting and ending with a letter or digit, e.g. my-app.',
    );
  }
}

/** Empty or missing directory only: the app is created from nothing. */
export function checkTargetDir(dir: string): void {
  if (!existsSync(dir)) return;
  if (!statSync(dir).isDirectory()) throw new GreenfieldError(`${dir} exists and is not a directory.`);
  const entries = readdirSync(dir);
  if (entries.length) {
    throw new GreenfieldError(
      `${dir} is not empty (${entries.slice(0, 3).join(', ')}${entries.length > 3 ? ', ...' : ''}). ` +
      `--host creates a new app; to add CDK Blocks to an existing app, run create-blocks-app in it without --host.`,
    );
  }
}

/**
 * Environment for the nested `npx create-next-app`. When this CLI itself runs
 * under `npx --package=<it>`, npm passes `npm_config_package` (and friends)
 * down, and a nested npx would then look for `create-next-app` inside this
 * package. Drop those; keep the rest (registry, cache, proxy settings).
 */
export function nestedNpxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of ['npm_config_package', 'npm_config_call', 'npm_command', 'npm_lifecycle_event', 'npm_lifecycle_script']) {
    delete out[key];
  }
  return out;
}

/**
 * How to start `npx` with `args`. On Windows npx is a `.cmd` shim, which Node
 * starts only through a shell, so the command line is built there with each
 * argument quoted. The arguments are validated names and fixed flags; one that
 * cmd.exe would expand even inside quotes is refused. Elsewhere: no shell.
 */
export function npxCommand(args: string[], platform: NodeJS.Platform = process.platform): { command: string; args: string[]; shell: boolean } {
  if (platform !== 'win32') return { command: 'npx', args, shell: false };
  const quote = (a: string) => {
    if (/^[A-Za-z0-9_\-.:/\\=@,+]+$/.test(a)) return a;
    if (/["%!^\r\n]/.test(a)) throw new GreenfieldError(`Can't pass ${JSON.stringify(a)} to npx on Windows safely.`);
    return `"${a}"`;
  };
  return { command: ['npx', ...args].map(quote).join(' '), args: [], shell: true };
}

/** Run create-next-app for `dir` (from its parent), like a developer would. */
export function createNextApp(dir: string, opts: { skipInstall?: boolean; env?: NodeJS.ProcessEnv } = {}): void {
  const env = nestedNpxEnv(opts.env ?? process.env);
  const args = [basename(dir), ...CREATE_NEXT_APP_ARGS, ...(opts.skipInstall ? ['--skip-install'] : [])];
  const parent = dirname(dir);
  const script = env[CREATE_NEXT_APP_SCRIPT_ENV];
  console.log(`\nCreating the Next.js app: npx ${CREATE_NEXT_APP_PACKAGE} ${args.join(' ')}\n`);
  if (script) {
    execFileSync(process.execPath, [script, ...args], { cwd: parent, stdio: 'inherit', env });
  } else {
    const c = npxCommand(['--yes', `--package=${CREATE_NEXT_APP_PACKAGE}`, 'create-next-app', ...args]);
    execFileSync(c.command, c.args, { cwd: parent, stdio: 'inherit', env, shell: c.shell });
  }
  if (!existsSync(join(dir, 'package.json'))) {
    throw new GreenfieldError(`${CREATE_NEXT_APP_PACKAGE} did not create ${join(dir, 'package.json')}.`);
  }
}

/** Write the platform config, exactly what the platform CLI's `create` writes for a Next.js app. */
export async function writePlatformConfig(dir: string, appName: string): Promise<string> {
  const file = PLATFORM_CONFIG_FILES[0];
  await writeFile(join(dir, file), platformAppConfig(appName));
  return file;
}

export function printGreenfieldNextSteps(dir: string, appName: string, skipInstall: boolean, region: string): void {
  console.log(`\n✓ ${appName} is ready: a Next.js app with a CDK Blocks backend, set up to deploy on ${PLATFORM_NAME}.\n`);
  console.log('Next steps:');
  console.log(`  cd ${dir}`);
  if (skipInstall) console.log('  npm install');
  console.log('  npm run dev             # Local dev loop: API + frontend, no AWS needed');
  printTwoStepDeploy(appName, region);
}
