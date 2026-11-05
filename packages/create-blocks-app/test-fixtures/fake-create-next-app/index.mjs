// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Stands in for create-next-app in tests (BLOCKS_CREATE_NEXT_APP_SCRIPT).
// Writes the files `create-next-app@16 <name> --yes --use-npm` writes that the
// Blocks overlay reads or edits, and no lockfile or node_modules.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [name, ...flags] = process.argv.slice(2);
for (const flag of flags) {
  if (!['--yes', '--use-npm', '--skip-install'].includes(flag)) throw new Error(`unexpected flag ${flag}`);
}
const dir = join(process.cwd(), name);
mkdirSync(join(dir, 'app'), { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({
  name,
  version: '0.1.0',
  private: true,
  scripts: { dev: 'next dev', build: 'next build', start: 'next start', lint: 'eslint' },
  dependencies: { next: '16.4.3', react: '19.3.0', 'react-dom': '19.3.0' },
  devDependencies: {
    '@tailwindcss/turbopack': '^4',
    '@types/node': '^20',
    '@types/react': '^19',
    '@types/react-dom': '^19',
    eslint: '^9',
    'eslint-config-next': '16.4.3',
    tailwindcss: '^4',
    typescript: '^5',
  },
}, null, 2) + '\n');
writeFileSync(join(dir, '.gitignore'), '# dependencies\n/node_modules\n\n# next.js\n/.next/\n/out/\n\n# env files (can opt-in for committing if needed)\n.env*\n\n# typescript\n*.tsbuildinfo\nnext-env.d.ts\n');
writeFileSync(join(dir, 'next.config.ts'), [
  'import type { NextConfig } from "next";',
  '',
  'const nextConfig: NextConfig = {',
  '  /* config options here */',
  '};',
  '',
  'export default nextConfig;',
  '',
].join('\n'));
writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, paths: { '@/*': ['./*'] } } }, null, 2) + '\n');
writeFileSync(join(dir, 'app', 'page.tsx'), 'export default function Home() {\n  return <main>Hello</main>;\n}\n');
