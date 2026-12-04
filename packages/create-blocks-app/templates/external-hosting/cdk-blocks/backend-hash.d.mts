/** The platform variable `npm run deploy` stores the hash in. */
export declare const BACKEND_HASH_VAR: string;
/** Hex SHA-256 of the backend source in cdk-blocks/ and the locked CDK Blocks package versions (16 characters). */
export declare function backendHash(projectRoot?: string): string;
/** BLOCKS_BACKEND_HASH: the backend hash bound to the API URL and platform environment it was deployed for. */
export declare function deployedHash(sourceHash: string, apiUrl: string | undefined, platformEnv: string | undefined): string;
