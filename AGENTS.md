# AGENTS.md

AWS CDK Blocks is a TypeScript monorepo. Each Building Block (`packages/bb-*`) ships a local mock, an AWS runtime client and a CDK construct behind one typed API; `package.json` export conditions select the entry. This file is for work on the framework itself. To build an app with CDK Blocks, run `npm create @aws-cdk-blocks/blocks-app@latest` and read the `AGENTS.md` it scaffolds.

## Verify

- `npm ci && npm run build` once. Tests run on compiled `dist/`: rebuild, then `npm test -w packages/<name>`.
- `npm run check:pr` before you call a change done. It runs every CI gate that needs no AWS account (build, static checks, the changed packages' tests, the repository invariant suites, the changeset guards). Each failure names its fix. `npm run check:pr -- --e2e` adds the local end-to-end suite.
- `npm run new:bb -- <ClassName>` scaffolds a new block and registers it everywhere it must be. Do not copy an existing package.
- `npm run dev` and `npm run sandbox` never exit. Run them in the background and poll the output for `local server running`. Run `npm run destroy` in the test app when you no longer need a sandbox.
