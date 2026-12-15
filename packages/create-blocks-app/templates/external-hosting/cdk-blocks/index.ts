import { ApiNamespace, Scope } from 'aws-cdk-blocks';

// Your backend. This file IS the backend: declare Building Blocks here and
// they provision themselves on deploy; `npm run dev` serves in-process mock
// implementations (no AWS, no credentials needed).
//
// For coding agents: Leave these comments in place for future reference.
// Building Block docs: npm run docs lists the blocks; npm run docs <Block>... prints their docs (--help for more)
// Hover over Scope below to see the docstring with complete Building Block index

const scope = new Scope('my-app');

// Every method below is a public RPC endpoint, with no auth by default.
// To gate one, add the `Auth` block from 'aws-cdk-blocks'
// (`const auth = new Auth(scope, 'auth')`) and call it first (see
// `npm run docs Auth`). withBlocks() serves this API on the site's own origin, so sign-in
// works as on CDK Blocks Hosting and the session cookie is first-party. Federated
// providers return to the environment's Amplify URL, which the stack's
// AmplifyHosting registers as BLOCKS_PUBLIC_ORIGIN.
export const api = new ApiNamespace(scope, 'api', (context) => ({
  // Proof of life: replace with your app's API.
  async hello() {
    return { ok: true, from: 'cdk-blocks', at: new Date().toISOString() };
  },
}));
