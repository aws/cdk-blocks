// ============================================================
// CDK Blocks Client for Amplify Gen 2
//
// This file configures the CDK Blocks typed client with:
// - API URL from amplify_outputs.json (custom.blocks_api_url)
// - Automatic Cognito token injection via middleware
//
// amplify_outputs.json is written by the Amplify sandbox or a deployment, so
// the URL points at the sandbox or deployed CDK Blocks API. Run the
// Amplify sandbox before starting the frontend. The CDK Blocks dev server on
// :3001 runs the backend locally, but this client does not call it.
//
// Usage in your frontend:
//   import { api } from 'cdk-blocks';
//   const result = await api.greet('World');
// ============================================================

import { ApiNamespaceClient, registerMiddleware } from 'aws-cdk-blocks/client';
import { fetchAuthSession } from 'aws-amplify/auth';
import outputs from '../amplify_outputs.json';

const BLOCKS_API_URL = outputs.custom?.blocks_api_url;
if (!BLOCKS_API_URL) {
  throw new Error('AWS CDK Blocks API URL (custom.blocks_api_url) not found in amplify_outputs.json. Run the Amplify sandbox or deploy the backend first.');
}

// Attach Cognito bearer token to every CDK Blocks API call
registerMiddleware({
  async onRequest(req) {
    const session = await fetchAuthSession();
    const token = session.tokens?.idToken?.toString();
    if (token) req.headers['Authorization'] = `Bearer ${token}`;
    return req;
  }
});

export const api = ApiNamespaceClient('api', { url: BLOCKS_API_URL });
