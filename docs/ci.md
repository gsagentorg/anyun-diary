# PR Checks (`.github/workflows/ci.yml`)

Two jobs, both on pull requests targeting `main` and manual `workflow_dispatch`.
`feat/public-v2` was the temporary integration branch and is no longer a trigger.

One workflow rather than two because both jobs run on the same events and the same
change set: a single `concurrency` group cancels superseded pushes for both together
(so a fresh Linux result is never paired with a stale Swift one), and the run reports
as one gate while each job still shows its own result. Split into separate
`Web Checks` / `Swift Regression Tests` workflows only if the two suites need
different triggers (e.g. `ios/**` path filters) or a different cadence.

## `linux` — `ubuntu-latest`

`pnpm install --frozen-lockfile` → `pnpm run check` → `pnpm test` (the full 24-step chain).

Every step is self-contained: browsers, S3 and network are replaced by fixtures and
mocks, so no secrets or services are needed.

**Architecture gate:** `test:architecture` rejects the orphaned `upload-blob`
scripts; PR #42 removed them from `package.json`, so this job is expected green
on top of current `main`.

## `macos` — `macos-latest`

This job exists for one reason: the iOS `--require-swift` variants only compile and
execute Swift on macOS. On Linux they print `SKIP: ... UNVERIFIED` and check source
contracts only. `--require-swift` makes a missing toolchain exit non-zero, so this job
is a real release gate rather than a silent pass.

Steps: `pnpm install --frozen-lockfile` → `xcrun --find swiftc` → pin `SDKROOT` (`xcrun --sdk macosx
--show-sdk-path`) → `pnpm run check` →
`pnpm run test:native-offline:required` → `pnpm run test:runtime-lyrics:required` →
the orphaned `scripts/test-native-retry.swift` compiled and run directly.

`SDKROOT` is exported to `$GITHUB_ENV` because the wrappers spawn `swiftc`
directly without `-sdk`; without it the driver can choose a mismatched target
(`arm64-apple-macosx26.0`) and fail to load the standard library.

What the required variants actually execute:

| Entry point | Swift files compiled and run |
| --- | --- |
| `test:native-offline:required` | `AnyunCacheConstants/Network/DiskCache/PlaybackCache/SchemeHandler` + `scripts/test-native-cache.swift`, and (via `test-native-sleep.mjs --require-swift`) `NativeSleep.swift` + `scripts/test-native-sleep.swift` with TS-generated fixtures |
| `test:runtime-lyrics:required` | `NativeLyrics.swift` + `scripts/test-native-lyrics.swift` |
| retry step (added here) | `NativeRetry.swift` + `scripts/test-native-retry.swift` |

`scripts/test-native-retry.swift` has no wrapper or npm script, so CI invokes it
directly; if it is later wired into an npm script, replace that step with the script.
