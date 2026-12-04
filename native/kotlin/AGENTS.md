# AWS CDK Blocks Kotlin – Agent Guide

Rules for this directory that no build file, test or CI check states. Paths are relative to `native/kotlin/`.

CI runs the jobs in `.github/workflows/native-kotlin-analysis.yml` and the Kotlin legs of `.github/workflows/native-sdk-e2e.yml`. `./run-e2e.sh --target jvm|ios|android` runs the e2e leg locally.

## Module dependencies

No check enforces these edges, so an added dependency passes CI:

- `codegen` does not depend on `runtime`. They ship independently and `codegen` runs at build time only.
- `runtime` does not depend on `codegen` or `plugin`. It is the only module shipped inside apps.
- `plugin` depends on `codegen` only, never on `runtime`.

A change that needs a new edge has the wrong approach. Reconsider it.

## Checks CI does not run

- CI does not build `example/android` or `example/kmp`. Each is its own Gradle build and reads a gitignored spec emitted from `example/typescript`. After a change to the plugin DSL or to the generated API surface, run `cd example/android && ./gradlew :app:assembleDebug` and fix the app code that no longer compiles.
- After a parser or model-builder change, run `cd example/android && ./gradlew :app:cdkBlocksDumpModel` and read the dumped types, namespaces and relationships. Tests assert on chosen cases; the dump shows the whole model for a real spec.
- After a generator change, read the regenerated goldens in `../codegen-fixtures/*/kotlin/`. The golden tests prove the output is stable and compiles, not that the API is the one you intended.

## Android credential store

The e2e sign-in tests cover the normal reads and writes of `KeyValueStore.android.kt` and `LegacyPrefsFile.android.kt`. They do not cover the upgrade path, because a fresh install has no legacy file. Before a release that changes either file, check on an emulator:

- Install a 0.2.0 build, sign in, then upgrade. `shared_prefs/cookies.xml` is deleted and the `_androidx_security_master_key_` alias is kept.
- A plain `cookies.xml` that the application wrote itself is left alone.
- On API 24+, a legacy file written by an earlier process and never opened in this one is deleted. `deleteSharedPreferences` is reported to return false for this case on some builds.
- On API 33+, a `KeyStoreException` is classified as the intended fault.

The runtime reads nothing from the legacy `EncryptedSharedPreferences` file. Do not add `androidx.security:security-crypto` back to read it.

## Changeset bump type

Nothing checks that the bump type matches the API change. Pick it by what the change does to a caller:

| Bump | Use for |
|------|---------|
| `major` | Anything source-breaking: a removed or renamed public declaration, a changed signature or return type, a new exhaustive-`when` branch, or a behaviour change a caller must handle |
| `minor` | New public API that existing code keeps compiling against |
| `patch` | Fixes and internal changes with no public API change |

Before 1.0.0 every breaking change was filed as `minor`. From 1.0.0 that is wrong: Dependabot, Renovate and a `1.+` Gradle constraint pull a `minor` release in without review, so a source-breaking change filed as `minor` ships to those callers as a silent break.

## Changeset text

The changeset text becomes the public changelog entry. Write the minimum a consumer needs to judge how the change affects their app. Leave out class names, file names, internal mechanisms and how the change was tested; those belong in the PR description. Write "Drop the `androidx.security:security-crypto` dependency from the Android runtime." rather than an account of how the old credential file is cleaned up.
