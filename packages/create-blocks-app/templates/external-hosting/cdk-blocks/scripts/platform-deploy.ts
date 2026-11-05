// Step 1 of the two-step deploy: `npm run deploy` deploys the CDK Blocks backend
// stack from this machine, then hands its API URL to the platform environment.
// Step 2 is the platform's own deploy (`<platform CLI> deploy --env <env>`), which builds and
// hosts the site exactly as the platform set it up; nothing from CDK Blocks runs there.
//
//   npm run deploy                             platform env production, stack <stackId>-prod
//   npm run deploy -- --platform-env preview   platform env preview,    stack <stackId>-platform-preview
//
// Order: the platform CLI and app are checked (and the app created if it doesn't
// exist yet) BEFORE the stack deploys, so a missing CLI or bad credentials
// fail in seconds instead of after the stack deploy. Creating the app first
// also gives its new IAM role the length of the stack deploy to propagate
// before step 2 needs it. Step 1 never writes the platform config file.
//
// Platform strings mirror create-blocks-app's src/hosting-platform.ts.
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

import { deployedHash } from '../backend-hash.mjs';
import { APP_DOMAIN, ARN_SERVICES, CONFIG_FILES, PLATFORM_CLI, PLATFORM_CLI_COMMAND, PLATFORM_NAME, PLATFORM_REGIONS } from '../platform-constants.mjs';

export { PLATFORM_CLI, PLATFORM_REGIONS };
export const PLATFORM_PRODUCTION_ENV = 'production';
export const API_URL_VAR = 'BLOCKS_API_URL';
/** The backend hash the build check compares against (see ../backend-hash.mjs). */
export const BACKEND_HASH_VAR = 'BLOCKS_BACKEND_HASH';
/** The platform environment the variables were set for; the build check's default mode reads it. */
export const PLATFORM_ENV_VAR = 'BLOCKS_PLATFORM_ENV';
/** The site origin Auth builds its sign-in callback on (same-origin sign-in). */
export const PUBLIC_ORIGIN_VAR = 'BLOCKS_PUBLIC_ORIGIN';
/** The app's host on the platform domain, as step 1 last read it; a later step 1 refuses if it vanishes. */
export const APP_HOST_VAR = 'BLOCKS_PLATFORM_APP_HOST';
export const PLATFORM_ENV_FLAG = '--platform-env';
/** The platform's limit on the names and values of all variables of one environment, together. */
export const ENV_VARS_LIMIT_BYTES = 4096;
/** The CLI's exit code for "resource not found". */
const NOT_FOUND_EXIT = 249;

/** Result of one CLI call. `code` is null when the CLI could not be started. */
export type CliResult = { code: number | null; stdout: string; stderr: string; missing?: boolean };
export type Cli = (args: string[], opts?: { env?: Record<string, string> }) => CliResult;

/** A CLI call that runs longer than this is stopped and reported as failed. */
export const CLI_TIMEOUT_MS = 120_000;

/** One cmd.exe argument: as is when plain, else double-quoted. Characters cmd.exe expands even inside quotes are refused. */
export function cmdQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-.:/\\=@,+]+$/.test(arg)) return arg;
  if (/["%!^\r\n]/.test(arg)) throw new Error(`Can't pass ${JSON.stringify(arg)} to a Windows command safely.`);
  // Trailing backslashes are doubled, or the closing quote would be read as escaped.
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * How to start `bin` with `args`. On Windows an npm-installed CLI is a `.cmd`
 * shim, which Node starts only through a shell, so the command line is built
 * there with each argument quoted (see cmdQuote). Elsewhere: no shell.
 */
export function commandFor(bin: string, args: string[], platform: NodeJS.Platform = process.platform): { command: string; args: string[]; shell: boolean } {
  if (platform !== 'win32') return { command: bin, args, shell: false };
  return { command: [bin, ...args].map(cmdQuote).join(' '), args: [], shell: true };
}

/**
 * Runs the real CLI from PATH, with no stdin, no pager and a time limit, so a
 * call that waits for input or hangs fails instead of stalling the deploy.
 */
export function spawnCli(cwd: string, bin = PLATFORM_CLI, timeoutMs = CLI_TIMEOUT_MS, platform: NodeJS.Platform = process.platform): Cli {
  return (args, opts = {}) => {
    let c: ReturnType<typeof commandFor>;
    try {
      c = commandFor(bin, args, platform);
    } catch (err) {
      return { code: null, stdout: '', stderr: (err as Error).message };
    }
    const r = spawnSync(c.command, c.args, {
      cwd,
      shell: c.shell,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
      env: { ...process.env, AWS_PAGER: '', ...opts.env },
    });
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ETIMEDOUT') {
      return { code: null, stdout: r.stdout ?? '', stderr: `${bin} ${args.slice(0, 2).join(' ')} timed out after ${timeoutMs / 1000}s` };
    }
    // Through cmd.exe a missing command is exit 1 and "is not recognized", not ENOENT.
    const notFoundInShell = c.shell && r.status === 1 && /is not recognized as an internal or external command/i.test(r.stderr ?? '');
    return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? String(r.error ?? ''), missing: code === 'ENOENT' || notFoundInShell };
  };
}

/** The AWS CLI, which carries the platform CLI as a subcommand. */
export const AWS_CLI = 'aws';

/**
 * Why a probe shows the command is not there: not found, or an AWS CLI without
 * the subcommand. Any other failure (for example `help` with no man-page
 * renderer installed, common on slim CI images) means the command exists, so
 * it is used and its real calls report their own errors.
 */
function notThere(r: CliResult): string | undefined {
  if (r.missing) return 'not found';
  // AWS CLI v2 answers an unknown subcommand with exit 252 and "Invalid choice".
  if (r.code !== 0 && /invalid choice/i.test(r.stderr + r.stdout)) return 'no such subcommand';
  return undefined;
}

/**
 * The platform CLI as the platform ships it: `aws <cli>` in AWS CLI v2, else a
 * binary named `<cli>` on PATH. The first call probes `aws <cli> help`
 * (local, no network; the binary on PATH with `--version`) and picks the
 * form for every later call. While neither is there, each call returns
 * `missing: true` and the AWS CLI's reason.
 */
export function platformCli(cwd: string, o: { timeoutMs?: number; platform?: NodeJS.Platform; spawn?: typeof spawnCli } = {}): Cli {
  const spawn = o.spawn ?? spawnCli;
  const viaAws = spawn(cwd, AWS_CLI, o.timeoutMs, o.platform);
  const bare = spawn(cwd, PLATFORM_CLI, o.timeoutMs, o.platform);
  let chosen: Cli | undefined;
  return (args, opts) => {
    if (!chosen) {
      const probe = viaAws([PLATFORM_CLI, 'help']);
      const awsWhy = notThere(probe);
      if (!awsWhy) {
        chosen = (a, oo) => viaAws([PLATFORM_CLI, ...a], oo);
        if (args.length === 1 && args[0] === 'help') return probe;
      } else {
        const bareProbe = bare(['--version']);
        const bareWhy = notThere(bareProbe);
        if (bareWhy) {
          // Name only the documented form: the fallback is not a public install.
          return { code: null, stdout: '', stderr: `\`${PLATFORM_CLI_COMMAND}\`: ${awsWhy}`, missing: true };
        }
        chosen = bare;
        if (args.length === 1 && args[0] === 'help') return bareProbe;
      }
    }
    return chosen(args, opts);
  };
}

/** One argument of a printed command: as is when plain, else single-quoted. */
const shQuote = (arg: string) => (/^[A-Za-z0-9_\-.:/=@,+]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);

/** A platform CLI command as the platform documents it, for the app's Region. */
export function platformCommand(args: string[], region: string): string {
  return [PLATFORM_CLI_COMMAND, ...args.map(shQuote), '--region', region].join(' ');
}

/**
 * Whether a CLI error is about the Region: the CLI's Region wording only, with
 * the app name removed first, so an app such as `region-tracker` or an
 * endpoint override never reads as a Region problem.
 */
export function isRegionError(text: string, appName = ''): boolean {
  const t = appName ? text.split(appName).join(' ') : text;
  return /\bruns in [a-z]{2}(?:-[a-z]+)+-\d|\b(?:unsupported|invalid|unknown) region(?![\w-])|\bspecify an? region(?![\w-])|\bnot (?:available|supported) in (?:the )?(?:region|[a-z]{2}(?:-[a-z]+)+-\d)\b|\b--region [a-z]{2}(?:-[a-z]+)+-\d cannot be used\b/i.test(t);
}

/** A warning when `region` is not one the platform lists, else undefined. Not a refusal: the list can grow. */
export function regionWarning(region: string): string | undefined {
  return PLATFORM_REGIONS.includes(region)
    ? undefined
    : `${region} is not one of the Regions ${PLATFORM_NAME} lists (${PLATFORM_REGIONS.join(', ')}); the ${PLATFORM_NAME} calls may fail there.`;
}

/**
 * Whether .cdk-blocks/config.json lets step 1 create the platform app: only a
 * literal `createPlatformApp: true`. A missing key (configs from before it
 * existed), `"false"`, or any other value does not.
 */
export function mayCreatePlatformApp(blocksConfig: unknown): boolean {
  return (blocksConfig as { createPlatformApp?: unknown } | null)?.createPlatformApp === true;
}

export class DeployArgsError extends Error {}

/**
 * Platform environment names: 1 to 40 characters, lowercase letters (the
 * platform's rule), here also digits and single hyphens, since the platform's
 * wording doesn't rule them out. `--` is refused: the site URLs use it to
 * separate a label from the app host.
 */
const ENV_NAME = /^[a-z0-9](?:[a-z0-9]|-(?!-))*$/;
const ENV_NAME_MAX = 40;

/** `npm run deploy [-- --platform-env <env>]` */
export function parseDeployArgs(argv: string[]): { platformEnv: string } {
  let platformEnv = PLATFORM_PRODUCTION_ENV;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === PLATFORM_ENV_FLAG || a.startsWith(`${PLATFORM_ENV_FLAG}=`)) {
      const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      if (!value || value.startsWith('-')) throw new DeployArgsError(`Missing value for ${PLATFORM_ENV_FLAG}, e.g. ${PLATFORM_ENV_FLAG} preview.`);
      if (!ENV_NAME.test(value) || value.length > ENV_NAME_MAX) {
        throw new DeployArgsError(`"${value}" isn't a valid environment name: use 1 to ${ENV_NAME_MAX} lowercase letters, digits and single hyphens.`);
      }
      platformEnv = value;
    } else {
      throw new DeployArgsError(`Unknown option ${a}. Usage: npm run deploy [-- ${PLATFORM_ENV_FLAG} <env>]`);
    }
  }
  return { platformEnv };
}

/**
 * The backend stack for a platform env. Production is the normal CDK Blocks
 * production stack; any other env gets its own sandbox-preset stack.
 */
export function platformStackName(stackId: string, platformEnv: string): string {
  return platformEnv === PLATFORM_PRODUCTION_ENV ? `${stackId}-prod` : `${stackId}-platform-${platformEnv}`;
}

/** The command that reruns step 1 for this env. */
export function deployCommand(platformEnv: string): string {
  return platformEnv === PLATFORM_PRODUCTION_ENV ? 'npm run deploy' : `npm run deploy -- ${PLATFORM_ENV_FLAG} ${platformEnv}`;
}

/** `ApiUrl` from a CDK `--outputs-file`: the stack that publishes one. */
export function apiUrlFromOutputs(outputs: unknown): string | undefined {
  for (const stack of Object.values((outputs ?? {}) as Record<string, Record<string, unknown> | null>)) {
    if (typeof stack?.ApiUrl === 'string' && stack.ApiUrl) return stack.ApiUrl;
  }
  return undefined;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Alias ARN of an environment, as carried in a custom domain's routing. */
const ALIAS_ARN = new RegExp(`^arn:aws[a-z-]*:(?:${ARN_SERVICES.join('|')}):[^:]*:[^:]*:(?:app|project)/[^/]+/environment/([^/]+)/alias/[^/]+$`);

type CustomDomain = { DomainStatus?: unknown; DomainName?: unknown; EnvironmentName?: unknown; Routing?: { alias?: { AliasArn?: unknown } } };
type DefaultDomain = { DomainName?: unknown; EnvironmentName?: unknown; Url?: unknown };
type DomainList = { domains?: (CustomDomain | null)[]; defaultDomains?: (DefaultDomain | null)[] };

/**
 * The two lists of `domain list --output json`. The platform documents no JSON
 * for this command, and its other JSON outputs are PascalCase, so both
 * spellings of the top-level keys are read. Undefined lists stay undefined.
 */
export function domainLists(domainList: unknown): DomainList {
  const d = (domainList ?? {}) as Record<string, unknown>;
  const pick = (camel: string, pascal: string) => (Array.isArray(d[camel]) ? d[camel] : Array.isArray(d[pascal]) ? d[pascal] : undefined);
  return { domains: pick('domains', 'Domains') as DomainList['domains'], defaultDomains: pick('defaultDomains', 'DefaultDomains') as DomainList['defaultDomains'] };
}

/** The env's active custom domain names, from `domain list --output json`. */
export function customDomainNames(domainList: unknown, platformEnv: string): string[] {
  const domains = domainLists(domainList).domains ?? [];
  const envOf = (d: CustomDomain) =>
    typeof d.EnvironmentName === 'string' ? d.EnvironmentName : String(d.Routing?.alias?.AliasArn ?? '').match(ALIAS_ARN)?.[1];
  return domains
    .filter((d): d is CustomDomain & { DomainName: string } => d?.DomainStatus === 'ACTIVE' && typeof d.DomainName === 'string')
    .filter((d) => envOf(d) === platformEnv)
    .map((d) => d.DomainName);
}

/** CORS patterns for the env's active custom domains. */
export function customDomainOrigins(domainList: unknown, platformEnv: string): string[] {
  return customDomainNames(domainList, platformEnv).map((name) => `^https://${escapeRegExp(name)}$`);
}

const onAppDomain = (host: string) => host.endsWith(`.${APP_DOMAIN}`) && /^[a-z0-9.-]+$/.test(host);

/** Each environment's default URL (`https://<host>`), from `domain list --output json`. */
export function defaultUrls(domainList: unknown): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of domainLists(domainList).defaultDomains ?? []) {
    const host = typeof d?.DomainName === 'string' ? d.DomainName.toLowerCase().replace(/\.$/, '') : undefined;
    if (!host || !onAppDomain(host) || typeof d?.EnvironmentName !== 'string') continue;
    out.set(d.EnvironmentName, `https://${host}`);
  }
  return out;
}

/**
 * The app's host on the platform domain, from the environments' default URLs:
 * the production URL's host, else the part after the first `--` of another
 * environment's host (`preview-ab12--<app host>`; a label never contains
 * `--`, an app name can). Undefined until the site has been deployed once:
 * the platform gives an environment its URL then.
 */
export function appHostFromDomains(domainList: unknown): string | undefined {
  const urls = defaultUrls(domainList);
  const production = urls.get(PLATFORM_PRODUCTION_ENV);
  if (production) return new URL(production).host;
  for (const url of urls.values()) {
    const host = new URL(url).host;
    const at = host.indexOf('--');
    if (at > 0) return host.slice(at + 2);
  }
  return undefined;
}

/**
 * The environment's public origin: its first active custom domain, else its
 * default URL from the platform. Never guessed: until the platform issues the
 * URL there is none.
 */
export function envPublicOrigin(o: { platformEnv: string; domainList: unknown }): string | undefined {
  const domain = customDomainNames(o.domainList, o.platformEnv)[0];
  if (domain) return `https://${domain}`;
  return defaultUrls(o.domainList).get(o.platformEnv);
}

/**
 * Bytes the platform counts for the environment's variables once ours are set:
 * the names and values written as JSON (`{"NAME":"value",...}`), as the
 * platform's limit is defined.
 */
export function envVarsBytes(varList: unknown, ours: [string, string][]): number {
  const mine = new Set(ours.map(([name]) => name));
  const entries = ((varList ?? {}) as { Variables?: unknown[] }).Variables ?? [];
  const all: Record<string, string> = {};
  for (const v of entries) {
    const e = (v ?? {}) as Record<string, unknown>;
    const name = [e.Name, e.Key, e.name].find((x) => typeof x === 'string') as string | undefined;
    if (!name || mine.has(name)) continue;
    const value = [e.Value, e.value].find((x) => typeof x === 'string') as string | undefined;
    all[name] = value ?? '';
  }
  for (const [name, value] of ours) all[name] = value;
  return Buffer.byteLength(JSON.stringify(all));
}

/** The value of one plaintext variable in `var list --output json`, or undefined. */
export function varValue(varList: unknown, name: string): string | undefined {
  const entries = (varList as { Variables?: unknown } | undefined)?.Variables;
  if (!Array.isArray(entries)) return undefined;
  for (const v of entries) {
    const e = (v ?? {}) as Record<string, unknown>;
    if ([e.Name, e.Key, e.name].includes(name)) {
      const value = e.Value ?? e.value;
      return typeof value === 'string' && value ? value : undefined;
    }
  }
  return undefined;
}

/** Why envVarsBytes undercounts the environment's variables, or undefined when it counts them all. */
export function envVarsUnmeasured(varList: unknown): string | undefined {
  const entries = (varList as { Variables?: unknown } | undefined)?.Variables;
  if (!Array.isArray(entries)) return 'the variable list could not be read';
  const parsed = entries.map((v) => (v ?? {}) as Record<string, unknown>);
  if (parsed.some((e) => ![e.Name, e.Key, e.name].some((x) => typeof x === 'string'))) return 'some variables have no name in the list';
  if (parsed.some((e) => e.Type === 'SENSITIVE' || typeof (e.Value ?? e.value) !== 'string')) return "secret values are not listed, so they aren't counted";
  return undefined;
}

/** A step 1 failure: what went wrong, and the exact command to run next. */
export class StepError extends Error {
  next: string;
  constructor(message: string, next: string) {
    super(message);
    this.next = next;
  }
}

const tail = (r: CliResult) => (r.stderr || r.stdout).trim().split('\n').slice(-5).join('\n');
const parse = (s: string) => {
  try { return JSON.parse(s); } catch { return undefined; }
};

export interface PlatformDeployOptions {
  appName: string | undefined;
  stackId: string;
  platformEnv: string;
  /** The app's AWS Region: the AWS CLI's (see ../stack-region.ts pinStackRegion). */
  region: string;
  /**
   * Whether step 1 may create a missing app: only when `createPlatformApp` in
   * .cdk-blocks/config.json is `true` (see mayCreatePlatformApp), which
   * create-blocks-app writes for a new app (`--host`).
   */
  createApp: boolean;
  cli: Cli;
  /**
   * Deploys the backend stack and returns the parsed CDK outputs file. Throws
   * when the deploy fails. `appHost` is the app's host on the platform domain
   * when the platform has issued one.
   */
  deployStack: (p: { platformEnv: string; stackName: string; extraCorsOrigins: string[]; publicOrigin: string | undefined; appHost: string | undefined }) => Promise<unknown>;
  /** Hash of the backend source being deployed, computed before the deploy (see ../backend-hash.mjs). */
  backendHash: string;
  /**
   * Where the CLI's `create` writes its config when step 1 creates the app.
   * Step 1 deletes it afterwards, so the app's own config file is never written.
   */
  createConfigPath: string;
  log?: (line: string) => void;
}

/** Step 1. Resolves with the API URL; throws StepError with the next command. */
export async function runPlatformDeploy(o: PlatformDeployOptions): Promise<string> {
  const log = o.log ?? ((l: string) => console.log(l));
  const rerun = deployCommand(o.platformEnv);
  const app = o.appName;
  if (!app) {
    throw new StepError(`${CONFIG_FILES[0]} has no "name", so there is no ${PLATFORM_NAME} app to deploy to.`, `Add "name" to ${CONFIG_FILES[0]}, then run: ${rerun}`);
  }
  const at = ['--app', app, '--region', o.region];
  const command = (args: string[]) => platformCommand(args, o.region);
  const shown = (args: string[]) => command([...args, '--app', app]);
  const regionHelp = `Set AWS_REGION to the Region the ${PLATFORM_NAME} CLI accepts, and change "region" in both .cdk-blocks/config.json and cdk.json to it. Then run: ${rerun}`;
  /** The next step for a CLI failure: the Region advice when the CLI's message is about the Region. */
  const nextFor = (r: CliResult, fallback: string) => (isRegionError(r.stderr + r.stdout, app) ? regionHelp : fallback);
  const urlHelp = `Check it with \`${command(['domain', 'list', '--app', app])}\`, then run: ${rerun}`;
  /** The way out of a refusal caused by a stored variable: check the URLs, or drop a value that is wrong. */
  const staleVarHelp = (name: string) =>
    `Check it with \`${command(['domain', 'list', '--app', app])}\`. If you set ${name} yourself, or the site was never deployed, remove it with \`${shown(['var', 'unset', name, '--env', o.platformEnv])}\`. Then run: ${rerun}`;
  const warning = regionWarning(o.region);
  if (warning) log(`[cdk-blocks] ⚠️  ${warning}`);
  const stackName = platformStackName(o.stackId, o.platformEnv);

  // 1. The platform CLI, which ships in AWS CLI v2 (see platformCli).
  // Only a missing CLI stops here; any other failure of the probe is left to
  // the real calls below, which report it with the command that failed.
  const help = o.cli(['help']);
  if (help.missing) {
    throw new StepError(
      `The ${PLATFORM_NAME} CLI is not available (${tail(help)}). Step 1 uses it to set the API URL on your ${PLATFORM_NAME} environment.`,
      `Install or update to the latest AWS CLI v2, check it with \`${PLATFORM_CLI_COMMAND} help\`, then run: ${rerun}`,
    );
  }

  // 2. The platform app. Created here if it doesn't exist yet: step 1 needs it
  // for the variables. `create` writes a config file, so it gets a throwaway
  // path: the app's own config file stays exactly as the developer wrote it.
  const appGet = o.cli(['app', 'get', ...at, '--output', 'json']);
  if (appGet.code !== 0) {
    if (appGet.code !== NOT_FOUND_EXIT && !/not found/i.test(appGet.stderr + appGet.stdout)) {
      throw new StepError(`Could not read ${PLATFORM_NAME} app ${app}: ${tail(appGet)}`, nextFor(appGet, `Check it with \`${shown(['app', 'get'])}\`, then run: ${rerun}`));
    }
    if (o.createApp !== true) {
      // An app added to with `create-blocks-app .` already exists somewhere; not
      // finding it here most likely means it lives in another Region.
      throw new StepError(
        `${PLATFORM_NAME} app ${app} was not found in ${o.region}, and step 1 creates an app only for a project made with --host ("createPlatformApp": true in .cdk-blocks/config.json). Nothing was deployed.`,
        `If the app lives in another Region, set AWS_REGION to it and change "region" in both .cdk-blocks/config.json and cdk.json. Otherwise create the app (\`${command(['create', '--name', app])}\`), or, for a --host project, set "createPlatformApp": true in .cdk-blocks/config.json. Then run: ${rerun}`,
      );
    }
    log(`[cdk-blocks] ${PLATFORM_NAME} app ${app} doesn't exist in ${o.region} yet. Creating it there.`);
    mkdirSync(dirname(o.createConfigPath), { recursive: true });
    rmSync(o.createConfigPath, { force: true }); // left by a run that was stopped
    let created: CliResult;
    try {
      created = o.cli(['create', '--name', app, '--config', o.createConfigPath, '--region', o.region], { env: { CI: 'true' } });
    } finally {
      rmSync(o.createConfigPath, { force: true });
    }
    if (created.code !== 0) {
      throw new StepError(`Could not create ${PLATFORM_NAME} app ${app}: ${tail(created)}`, `Fix the cause, then run: ${rerun}`);
    }
    log(`[cdk-blocks] Created ${PLATFORM_NAME} app ${app} (environments: preview, production)`);
  }

  // 3. The environment.
  const envGet = o.cli(['env', 'get', ...at, '--env', o.platformEnv, '--output', 'json']);
  if (envGet.code !== 0) {
    const missing = envGet.code === NOT_FOUND_EXIT || /not found/i.test(envGet.stderr + envGet.stdout);
    throw new StepError(
      missing ? `${PLATFORM_NAME} app ${app} has no environment "${o.platformEnv}".` : `Could not read ${PLATFORM_NAME} environment ${o.platformEnv}: ${tail(envGet)}`,
      missing
        ? `Create it with \`${shown(['env', 'create', '--name', o.platformEnv])}\`, or pick another with ${PLATFORM_ENV_FLAG}. Then run: ${rerun}`
        : `Check it with \`${shown(['env', 'get', '--env', o.platformEnv])}\`, then run: ${rerun}`,
    );
  }

  // 4. The app's URLs: each environment's default URL and its custom domains.
  // Required: the stack's Origin checks and sign-in callback are built from
  // them, so deploying without them would lock the live site out.
  const domains = o.cli(['domain', 'list', ...at, '--output', 'json']);
  if (domains.code !== 0) {
    throw new StepError(`Could not read the URLs of ${PLATFORM_NAME} app ${app} (domain list failed: ${tail(domains).split('\n')[0]}). Nothing was deployed.`, urlHelp);
  }
  const domainList: unknown = parse(domains.stdout);
  if (!domainList || typeof domainList !== 'object') {
    throw new StepError(`Could not read the URLs of ${PLATFORM_NAME} app ${app}: domain list printed no JSON. Nothing was deployed.`, urlHelp);
  }
  // An output with neither list is a shape step 1 doesn't know; reading it as
  // "no URLs" would take a live app for a new one and deploy the stack without
  // the site's origins. A new app prints only `domains` (the CLI's
  // output on a new app: `{"domains": []}`), so a missing default list alone is
  // fine; the BLOCKS_PUBLIC_ORIGIN check below catches a live app that lost it.
  const lists = domainLists(domainList);
  if (!lists.domains && !lists.defaultDomains) {
    throw new StepError(`Could not read the URLs of ${PLATFORM_NAME} app ${app}: domain list printed neither "domains" nor "defaultDomains". Nothing was deployed.`, urlHelp);
  }
  // An active custom domain needs a deployed site, which always has a default
  // URL: a list without them is a shape step 1 doesn't know.
  if (!lists.defaultDomains?.length && (lists.domains ?? []).some((d) => d?.DomainStatus === 'ACTIVE')) {
    throw new StepError(`Could not read the URLs of ${PLATFORM_NAME} app ${app}: domain list printed an active custom domain but no "defaultDomains". Nothing was deployed.`, urlHelp);
  }
  const extraCorsOrigins = customDomainOrigins(domainList, o.platformEnv);
  if (extraCorsOrigins.length) log(`[cdk-blocks] CORS also allows the custom domains: ${extraCorsOrigins.join(', ')}`);
  const appHost = appHostFromDomains(domainList);
  if (appHost) log(`[cdk-blocks] ${PLATFORM_NAME} serves this app at ${appHost}`);
  else log(`[cdk-blocks] ${PLATFORM_NAME} has not given this app a URL yet: it does on the first site deploy.`);

  // 5. The site origin federated sign-in returns to.
  const publicOrigin = envPublicOrigin({ platformEnv: o.platformEnv, domainList });

  // The environment's variables: for the size check below, and as a second
  // guard. A public origin set by an earlier step 1 means the platform had
  // issued a URL; if domain list now returns none, its output is not what
  // step 1 expects, and deploying would lock the live site out.
  const listed = o.cli(['var', 'list', ...at, '--env', o.platformEnv, '--output', 'json']);
  const varList = listed.code === 0 ? parse(listed.stdout) : undefined;
  const previousOrigin = varValue(varList, PUBLIC_ORIGIN_VAR);
  // With no readable list and no URL either, this may be a live environment we
  // can't see: refuse. A first deploy is unaffected, since its var list works
  // (and the var set calls below would need the same access anyway).
  if (!publicOrigin && listed.code !== 0) {
    throw new StepError(
      `${PLATFORM_NAME} environment ${o.platformEnv} has no URL in domain list, and its variables could not be read (var list failed: ${tail(listed).split('\n')[0]}), so step 1 can't tell whether the site is live. Nothing was deployed.`,
      `Check it with \`${shown(['var', 'list', '--env', o.platformEnv])}\`, then run: ${rerun}`,
    );
  }
  const previousHost = varValue(varList, APP_HOST_VAR);
  if (previousHost && !appHost) {
    throw new StepError(
      `${PLATFORM_NAME} environment ${o.platformEnv} has ${APP_HOST_VAR}=${previousHost} from an earlier deploy, but domain list returned no app host. Nothing was deployed.`,
      staleVarHelp(APP_HOST_VAR),
    );
  }
  if (previousOrigin && !publicOrigin) {
    throw new StepError(
      `${PLATFORM_NAME} environment ${o.platformEnv} has ${PUBLIC_ORIGIN_VAR}=${previousOrigin} from an earlier deploy, but domain list returned no URL for it. Nothing was deployed.`,
      staleVarHelp(PUBLIC_ORIGIN_VAR),
    );
  }
  if (publicOrigin) log(`[cdk-blocks] Sign-in callbacks go to ${publicOrigin}`);
  else log(`[cdk-blocks] ${PLATFORM_NAME} environment ${o.platformEnv} has no URL yet; federated sign-in has no callback origin until the next ${rerun}`);

  // 6. The backend stack.
  log(`[cdk-blocks] Deploying backend stack ${stackName} for ${PLATFORM_NAME} environment ${o.platformEnv}`);
  let outputs: unknown;
  try {
    outputs = await o.deployStack({ platformEnv: o.platformEnv, stackName, extraCorsOrigins, publicOrigin, appHost });
  } catch (err) {
    throw new StepError(
      `The backend stack deploy failed (${(err as Error).message.split('\n')[0]}). Nothing was changed on ${PLATFORM_NAME}.`,
      `Fix the error above, then run: ${rerun}`,
    );
  }
  const apiUrl = apiUrlFromOutputs(outputs);
  if (!apiUrl) {
    throw new StepError(`Stack ${stackName} has no ApiUrl output.`, `Check its outputs in CloudFormation, then run: ${rerun}`);
  }

  // 7. The variables on the platform environment. The next platform deploy
  // builds with them: withBlocks() inlines the URL into the site, and its
  // build check compares the hash with the backend source it builds.
  const hash = deployedHash(o.backendHash, apiUrl, o.platformEnv);
  const vars: [string, string][] = [
    [API_URL_VAR, apiUrl],
    [BACKEND_HASH_VAR, hash],
    [PLATFORM_ENV_VAR, o.platformEnv],
    ...(publicOrigin ? ([[PUBLIC_ORIGIN_VAR, publicOrigin]] as [string, string][]) : []),
    ...(appHost ? ([[APP_HOST_VAR, appHost]] as [string, string][]) : []),
  ];
  const bytes = envVarsBytes(varList, vars);
  const unmeasured = listed.code === 0 ? envVarsUnmeasured(varList) : `var list failed: ${tail(listed).split('\n')[0]}`;
  if (unmeasured) log(`[cdk-blocks] ⚠️  Can't check the ${ENV_VARS_LIMIT_BYTES}-byte variable limit fully (${unmeasured}); if a var set fails for size, remove variables you no longer need.`);
  if (bytes > ENV_VARS_LIMIT_BYTES) {
    throw new StepError(
      `The stack deployed, but the variables of ${PLATFORM_NAME} environment ${o.platformEnv} would take ${bytes} bytes with these, over the ${ENV_VARS_LIMIT_BYTES}-byte limit. Nothing was set.`,
      `Remove variables you no longer need (\`${shown(['var', 'list', '--env', o.platformEnv])}\`), then run: ${rerun}`,
    );
  }
  for (const [name, value] of vars) {
    // --scope ALL: the build reads these (withBlocks()) and so does server
    // code at runtime. An existing variable otherwise keeps its old scope.
    const set = o.cli(['var', 'set', name, value, ...at, '--env', o.platformEnv, '--scope', 'ALL']);
    if (set.code !== 0) {
      throw new StepError(
        `The stack deployed, but setting ${name} on ${PLATFORM_NAME} failed: ${tail(set)}`,
        `Fix the cause, then run: ${rerun} (it sets every variable again)`,
      );
    }
  }
  log(`[cdk-blocks] Set ${API_URL_VAR} on ${PLATFORM_NAME} environment ${o.platformEnv}: ${apiUrl}`);
  log(`[cdk-blocks] Set ${BACKEND_HASH_VAR}=${hash} and ${PLATFORM_ENV_VAR}=${o.platformEnv}`);
  log('');
  const siteDeploy = command(['deploy', '--env', o.platformEnv]);
  if (appHost && publicOrigin) {
    log(`✅ Backend ready. Next, deploy the site: ${siteDeploy}`);
  } else {
    // The platform issues an environment's URL on its first site deploy. With
    // no app host yet the API refuses the site's browser calls; with no URL
    // for this environment, federated sign-in has no callback.
    const missing = appHost ? 'federated sign-in its callback URL' : "that URL; until then the API refuses the site's browser calls";
    log(`✅ Backend ready. ${PLATFORM_NAME} has not given this environment a URL yet, so two more commands:`);
    log(`   ${siteDeploy}    # deploys the site; ${PLATFORM_NAME} gives it its URL`);
    log(`   ${rerun}    # gives ${missing}`);
  }
  return apiUrl;
}
