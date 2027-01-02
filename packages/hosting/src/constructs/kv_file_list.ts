// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * KeyValueStore key prefix of the builds' file lists: `f:<buildId>` holds the
 * list's version and bucket count, `f:<buildId>:<version>:<n>` one bucket. Written by `kvs_router.ts`,
 * retained and pruned by `kv_keys_handler.ts` (bundled for Lambda, so this
 * module imports nothing).
 *
 * @internal Framework-only.
 */
export const FILE_LIST_KEY_PREFIX = 'f:';
