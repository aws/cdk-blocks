---
"@aws-cdk-blocks/create-blocks-app": patch
---

`create-blocks-app` now installs dependencies with the project's own package manager instead of always running `npm install`. It reads the `packageManager` field, then a lockfile or `pnpm-workspace.yaml` in the project or an enclosing workspace, then the manager that launched the CLI (`pnpm dlx`, `yarn dlx`, `bunx`), and falls back to npm. The "Next steps" it prints use the same manager.

In a pnpm project it lists the `cdk-blocks/` folder in `pnpm-workspace.yaml` (creating the file when the project has none) rather than editing `package.json#workspaces`, which pnpm does not read. When the file's `packages` entry is not a plain list, the CLI prints the line to add and leaves the file as it is.
