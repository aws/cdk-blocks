// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

// On demand, under the prerendered `/about`.
export const GET: RequestHandler = ({ params }) => json({ topic: params.topic });
