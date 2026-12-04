# AWS CDK Blocks Swift – Agent Guide

Rules for this directory that no test, lint or CI check states. Paths are relative to `native/swift/`. Wire-format and naming behaviour of the generator is pinned by `Tests/BlocksCodegenTests/` and the goldens in `../codegen-fixtures/`; a failing test there is the rule.

## Target dependencies

No check enforces these, so a violation passes CI:

- `BlocksCodegen` imports only Foundation. It is a build-time tool, and CI builds it only on macOS and iOS, where an `import SwiftUI` or `import UIKit` compiles.
- `BlocksCodegen` does not depend on `BlocksRuntime`. They ship independently and codegen runs at build time only.
- `BlocksRuntime` does not depend on `BlocksCodegen` or a plugin target. It is the only target shipped inside apps.
- The plugins depend on `swift-code-generator` only, never on the runtime.

A change that needs a new edge has the wrong approach. Reconsider it.

## Codegen

- Records are not structurally deduplicated: two methods that return the same anonymous record shape get two types, each named after its method. The TypeScript compiler synthesizes identical object shapes from unrelated source types, so sharing one type would name a method's result after an unrelated method. Same-shaped unions are deduplicated (`structuralKeyOfUnion` in `Sources/BlocksCodegen/CodegenModelBuilder.swift`).
- Do not add reference types to the IR (`Sources/BlocksCodegen/CodegenModel.swift`, `RPCModel.swift`, `SpecTypes.swift`) or to the data types the runtime ships.

## Changeset bump type

Nothing checks that the bump type matches the API change: `scripts/changeset-guard.ts block-major` at the repository root reads only the root `.changeset/`. Apps depend on the package with `from: "1.0.0"`, which takes every release below 2.0.0, so a breaking change filed as `minor` ships as a silent break. Pick the bump by what an app on the previous release sees:

| Bump | When |
|---|---|
| `major` | An app's code stops compiling or behaves differently: a removed or renamed public symbol or generated type, a changed signature or return type, a new case an exhaustive `switch` must handle, a raised minimum Swift toolchain or Xcode, or a changed default path or wire format. |
| `minor` | A backward-compatible addition, or a deprecation. |
| `patch` | A fix that changes no public API. |

Flag a `major` changeset for maintainer review. Remove a deprecated API only in a `major` release.

## Checks CI does not run

- After a builder change, generate from a real application spec before and after the change (`swift run swift-code-generator <spec> <output-dir>`) and read the diff of `Models.swift`. The fixtures cover chosen shapes; a real spec shows unintended renames.
- After a runtime change, run the demo app under `Demo/swift-demo/` against a deployed sandbox. No workflow exercises its HTTP, WebSocket and Keychain paths together in an app.
