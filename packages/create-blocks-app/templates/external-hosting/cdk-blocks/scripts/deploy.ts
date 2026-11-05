// `npm run deploy`: step 1 of 2. Deploys the CDK Blocks backend stack, then sets
// BLOCKS_API_URL on the platform environment. Step 2 is the platform CLI's `deploy`.
// See ./platform-deploy.ts for the order and the environment option.
import { deploy, getStackId, OUTPUTS_DIR } from 'aws-cdk-blocks/scripts';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { APP_HOST_VAR, readPlatformAppName } from '../platform.js';
import { pinStackRegion } from '../stack-region.js';
import { backendHash } from '../backend-hash.mjs';
import { DeployArgsError, PLATFORM_PRODUCTION_ENV, StepError, commandFor, deployCommand, mayCreatePlatformApp, parseDeployArgs, platformCli, runPlatformDeploy } from './platform-deploy.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..', '..');
const cdkAppPath = join(__dirname, '..', 'index.cdk.ts');

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf-8'));

/** A non-production platform env: its own sandbox-preset stack, <stackId>-platform-<env>. */
function deployPlatformSandbox(platformEnv: string, outputsFile: string, env: NodeJS.ProcessEnv): Promise<void> {
  const args = [
    'cdk', 'deploy', '--require-approval', 'never', '--ci', '--progress', 'events',
    '--outputs-file', outputsFile,
    '--context', `projectRoot=${projectRoot}`,
    '--context', 'sandboxMode=true',
    '--context', `platformEnv=${platformEnv}`,
  ];
  // npx is a .cmd shim on Windows, which needs a shell (see commandFor).
  const c = commandFor('npx', args);
  return new Promise((resolve, reject) => {
    const child = spawn(c.command, c.args, {
      cwd: projectRoot,
      shell: c.shell,
      stdio: 'inherit',
      env: { ...env, NODE_OPTIONS: '--conditions=cdk', BLOCKS_STAGE: 'sandbox' },
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`cdk deploy exited with ${code}`))));
  });
}

try {
  const { platformEnv } = parseDeployArgs(process.argv.slice(2));
  // The AWS CLI's Region, which must match the one recorded with the app
  // (.cdk-blocks/config.json and cdk.json), for every AWS call below.
  let region: string;
  try {
    region = pinStackRegion(projectRoot);
  } catch (err) {
    throw new StepError((err as Error).message, `Fix the region, then run: ${deployCommand(platformEnv)}`);
  }
  await runPlatformDeploy({
    appName: readPlatformAppName(projectRoot),
    stackId: getStackId(projectRoot),
    platformEnv,
    region,
    cli: platformCli(projectRoot),
    // The source being deployed, before CDK synth writes anything.
    backendHash: backendHash(projectRoot),
    // Throwaway: `create` writes its config here, and step 1 deletes it.
    createConfigPath: join(projectRoot, OUTPUTS_DIR, 'platform-create.jsonc'),
    createApp: mayCreatePlatformApp(readJson(join(projectRoot, '.cdk-blocks', 'config.json'))),
    async deployStack({ extraCorsOrigins, publicOrigin, appHost }) {
      // Read by ../platform.ts at synth.
      const vars: Record<string, string> = {
        BLOCKS_EXTRA_CORS_ORIGINS: extraCorsOrigins.join(','),
        ...(publicOrigin ? { BLOCKS_PUBLIC_ORIGIN: publicOrigin } : {}),
        ...(appHost ? { [APP_HOST_VAR]: appHost } : {}),
      };
      if (platformEnv === PLATFORM_PRODUCTION_ENV) {
        Object.assign(process.env, vars);
        let apiUrl: string | undefined;
        await deploy({ cdkAppPath, projectRoot, onDeployed: (d) => { apiUrl = d.apiUrl; } });
        return { backend: { ApiUrl: apiUrl } };
      }
      const outputsFile = join(OUTPUTS_DIR, `outputs-platform-${platformEnv}.json`);
      await deployPlatformSandbox(platformEnv, outputsFile, { ...process.env, ...vars });
      return readJson(join(projectRoot, outputsFile));
    },
  });
} catch (error) {
  if (error instanceof StepError) {
    console.error(`\n❌ ${error.message}`);
    console.error(`\nNext: ${error.next}`);
  } else if (error instanceof DeployArgsError) {
    console.error(`❌ ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
}
