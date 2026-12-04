export declare const REGION_CODE: RegExp;
export declare function profileRegion(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string | undefined;
export declare function resolveAwsRegion(o?: { env?: NodeJS.ProcessEnv; fromProfile?: (env: NodeJS.ProcessEnv) => string | undefined }): { region: string; source: string } | undefined;
