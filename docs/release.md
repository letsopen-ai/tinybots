# Release process

This is the one place to read for how tinybots desktop releases work: how
merges to `main` automatically cut versions and tags, what triggers a release,
how the signed packages are built and published, how to run a dry run, how to
retry or yank a bad release, and which signing material and GitHub settings
the repository requires.

The repository is `letsopen-ai/tinybots`. The desktop client is `tinybots`; the
Rust crate is `crates/tinybots-node` and the packages are scoped `@tinybots/*`.

Two workflows cooperate with a clean separation of duties:

- `.github/workflows/auto-release.yml` runs `semantic-release` on pushes to
  `main` that touch desktop node release paths, bumps version files, updates
  `CHANGELOG.md`, and pushes the release commit and `vX.Y.Z` tag over SSH using
  the repository-scoped write deploy key (`RELEASE_DEPLOY_KEY`). The `v*` tag
  push automatically triggers `.github/workflows/release.yml`; auto-release
  never dispatches it explicitly.
- `.github/workflows/release.yml` is the **sole publisher**. It triggers on
  `v*` tag pushes (and keeps `workflow_dispatch` for dry runs and manual
  recovery), checks out the exact tag, runs the release gate, builds and signs
  the desktop packages, verifies every asset, updater signature, `latest.json`
  and `SHA256SUMS`, and publishes the GitHub Release.

Nothing in this document is a substitute for the workflows; if the two
disagree, the workflows win and this page is a bug.

## Decisions this process implements

Recorded by the owner on 21 December 2026, including the macOS runner choice
confirmed after the first dry run, plus the automatic semantic-release pipeline
adopted in #282. They are final for this pipeline.

- **Releases are fully automatic on merge to `main`.** There are no manual
  version-bump pull requests, no manual `git tag` commands in normal
  operation (recovery-only exceptions are documented under [Retry a failed
  run](#retry-a-failed-run)), and no Personal Access Token (PAT). Automation
  pushes use a repository-scoped SSH write deploy key, not `GITHUB_TOKEN`.
  Merging a Conventional Commit that touches desktop node release paths
  triggers version calculation, changelog generation, tagging, and
  publication.
- **macOS is Apple silicon only (arm64).** No Intel build and no universal
  build.
- **The macOS runner is the hosted `macos-15` runner**, as decided by the
  owner. It is one `runs-on:` line, and changing that single line is how
  another runner would be used. The Developer ID certificate and notarization
  material come from repository secrets and are imported into a temporary
  keychain; there is no `MACOS_RELEASE_RUNNER` variable and no ad-hoc
  fallback.
- **Windows is an unsigned NSIS installer for now.** The release notes must
  tell users about the SmartScreen prompt.
- **Linux is not code-signed.** That is normal on Linux. Ship the AppImage and
  the `.deb`, plus a `SHA256SUMS` file so users can verify the download.
- **Mobile is the installable PWA built from `packages/web`.** It is not a
  native Tauri iOS or Android app, and no mobile target is built.
- **The version is semver.** Releases check for updates on the stable channel
  only; prereleases are not offered as updates. While the major version is `0`,
  breaking changes bump the minor version instead of jumping to `1.0.0`.

The pipeline reflects these decisions. It does not add Intel or universal
macOS builds, a Windows signature, a Linux signature, or mobile targets.

## Automatic release flow

```text
Pull request with Conventional Commit title and commits
  (.github/workflows/commits.yml lints title + commits with commitlint.config.mjs)
    |
    v
Squash / merge to main
    |
    v
.github/workflows/auto-release.yml (on: push -> main, filtered by NODE_RELEASE_PATHS)
    |
    v
semantic-release (.releaserc.json)
  1. ./scripts/semantic-release-node.mjs
     - Filters commits since last v* tag with scripts/release-scope.mjs
     - Wraps official @semantic-release/commit-analyzer (Conventional Commits preset)
       and caps major -> minor while current version is 0.x
     - Wraps official @semantic-release/release-notes-generator so CHANGELOG.md
       and release notes contain only desktop node commits
  2. @semantic-release/changelog -> updates CHANGELOG.md
  3. @semantic-release/exec (prepareCmd)
     -> node scripts/prepare-semantic-release.mjs <nextVersion>
     -> updates crates/tinybots-node/tauri.conf.json
     -> runs scripts/sync-version.mjs (package.json, Cargo.toml, Cargo.lock)
     -> verifies checkVersions() reports zero mismatches
     -> regenerates third-party notices via scripts/notices.mjs
        (desktop notices embed the Cargo.lock SHA-256; only changed files are written)
  4. @semantic-release/git
     -> commits the header-only "chore(release): <version>" message (version
        files, CHANGELOG.md and any changed THIRD_PARTY_NOTICES.md files; no
        body and never the generated release notes) WITHOUT [skip ci], and
        pushes to main over SSH using the write deploy key
  5. semantic-release creates and pushes tag v<version> on the release commit
     over SSH using the same write deploy key
  6. @semantic-release/exec (successCmd)
     -> node scripts/semantic-release-result.mjs <version> v<version>
     -> appends version=<version> and tag=v<version> to GITHUB_OUTPUT
    |
    v
auto-release.yml validates version/tag, verifies the remote tag with
  git ls-remote origin "refs/tags/$TAG", and writes a run summary
  (no workflow dispatch, no GITHUB_TOKEN push)
    |
    v
The v<version> tag push automatically triggers release.yml on: push: tags: ["v*"]
    |
    v
.github/workflows/release.yml (sole publisher)
  gate -> macos + windows + linux -> assemble (verify, draft, upload, verify, publish)
```

Pull request titles are linted as the squash subject GitHub will create —
`<title> (#<PR number>)` — against the 120-character header limit. A title
that would only fit without the ` (#N)` suffix is rejected before merge so
the landing commit on `main` stays valid.

If no commit since the previous tag touches `NODE_RELEASE_PATHS` (or none of
the matching commits has a releasable Conventional Commit type),
`semantic-release` exits cleanly without creating a commit, tag, or
`GITHUB_OUTPUT` values, and `auto-release.yml` reports that no release was
needed without pushing a tag or starting `release.yml`.

## Version bump rules

`./scripts/semantic-release-node.mjs` evaluates only commits touching
`NODE_RELEASE_PATHS` since the previous `v*` tag on `main`, using the
Conventional Commits preset (Conventional Changelog 9, compatible with
semantic-release 25's release-notes-generator and its writer 8):

| Commit type (touching `NODE_RELEASE_PATHS`) | Current version `0.x` | Current version `>= 1.0.0` |
| --- | --- | --- |
| `fix`, `perf`, and standard Git reverts with a `This reverts commit <sha>.` trailer | `patch` (`0.3.1` → `0.3.2`) | `patch` (`1.2.0` → `1.2.1`) |
| `feat` | `minor` (`0.3.1` → `0.4.0`) | `minor` (`1.2.0` → `1.3.0`) |
| Breaking change (`!` in header or `BREAKING CHANGE:` footer) | `minor` (`0.3.1` → `0.4.0`, capped below `1.0.0`) | `major` (`1.2.0` → `2.0.0`) |
| `chore`, `docs`, `ci`, `refactor`, `style`, `test`, `build` (non-breaking) | No release | No release |
| Any commit touching only non-node paths (`packages/web`, `packages/cloud`, `packages/protocol`, `packages/desktop-ui`, `docs`, etc.) | No release (excluded from changelog) | No release (excluded from changelog) |

A revert is treated as a patch only when `@semantic-release/commit-analyzer`
recognizes it as a Git revert, which requires the `This reverts commit <sha>.`
trailer produced by `git revert` (or an equivalent body with that trailer). A
bare `revert:` header without that trailer is not classified as a revert and
does not trigger a release.

For example, with `v0.3.1` as the last release tag, a merged `feat(node): ...`
commit (or a `0.x` breaking change) produces `0.4.0` as the first automated
release rather than jumping to `1.0.0`. Commits that only touch `packages/web`,
`packages/cloud`, `packages/protocol`, `packages/desktop-ui`, or `docs/` never
trigger a desktop release and are excluded from `CHANGELOG.md` and release
notes even when they land alongside desktop commits.

## Desktop release path scope (`NODE_RELEASE_PATHS`)

`scripts/release-scope.mjs` exports the authoritative frozen
`NODE_RELEASE_PATHS` list. `.github/workflows/auto-release.yml` duplicates this
exact list in the exact same order under `on.push.paths` (verified by
`scripts/test/semantic-release-config.test.mjs`):

```text
crates/tinybots-node/**
crates/tinybots-protocol/**
Cargo.toml
Cargo.lock
.cargo/**
package.json
pnpm-workspace.yaml
scripts/package-macos.mjs
scripts/package-windows.mjs
scripts/package-linux.mjs
scripts/package-linux-appimage.mjs
scripts/cua-driver-release.mjs
scripts/updater-signing.mjs
scripts/release-assets.mjs
scripts/sync-version.mjs
scripts/notices.mjs
scripts/generate-tray-icons.mjs
scripts/prepare-semantic-release.mjs
scripts/semantic-release-node.mjs
scripts/semantic-release-result.mjs
scripts/release-scope.mjs
.releaserc.json
.github/workflows/auto-release.yml
.github/workflows/release.yml
```

Why each group is included:

- `crates/tinybots-node/**`, `crates/tinybots-protocol/**`, `Cargo.toml`,
  `Cargo.lock`, `.cargo/**`: desktop Rust binary, embedded protocol crate,
  Tauri config, Rust dependencies and Cargo configuration.
- `package.json`, `pnpm-workspace.yaml`: root scripts and pinned tooling
  (`@tauri-apps/cli`, `semantic-release`, root commitlint/semantic-release
  dependencies, etc.) used to build and package the desktop client. Root
  `package.json` remains a desktop release path because it pins the desktop
  tooling. `pnpm-lock.yaml` is deliberately **excluded**: it is the shared
  workspace lockfile and cannot distinguish a node-only dependency change from
  a web/cloud dependency change, so a lockfile update must not trigger a
  desktop release or enter the node changelog by itself. A commit that touches
  a real desktop path is still included even if it also updates
  `pnpm-lock.yaml`; a web/cloud dependency commit touching only package files
  under `packages/*` and the shared lockfile is ignored.
- `scripts/package-*.mjs`, `scripts/cua-driver-release.mjs`,
  `scripts/updater-signing.mjs`, `scripts/release-assets.mjs`,
  `scripts/sync-version.mjs`, `scripts/notices.mjs`,
  `scripts/generate-tray-icons.mjs`: packaging, signing, version-sync,
  third-party notices and icon generation scripts that directly affect desktop
  artifacts.
- `scripts/prepare-semantic-release.mjs`, `scripts/semantic-release-node.mjs`,
  `scripts/semantic-release-result.mjs`, `scripts/release-scope.mjs`,
  `.releaserc.json`, `.github/workflows/auto-release.yml`,
  `.github/workflows/release.yml`: release automation and build/publish
  workflows.

`packages/web`, `packages/cloud`, `packages/protocol`, `packages/desktop-ui`
and `docs/` are deliberately excluded so Cloudflare Worker / PWA deploys and
documentation updates never trigger unnecessary desktop builds.

## Version: one source of truth

`crates/*/tauri.conf.json` is the source of truth. Today that is
`crates/tinybots-node/tauri.conf.json` (its `"version"` field).

Why the Tauri config and not `package.json`:

- The Tauri bundler reads `tauri.conf.json` to stamp the app and dmg.
- `scripts/package-macos.mjs` reads the version from `tauri.conf.json`
  directly, and `scripts/package-windows.mjs` and `scripts/package-linux.mjs`
  read it through `packageVersion()` in `scripts/cua-driver-release.mjs`.
- The root `package.json` is private and is not what the installers are built
  from.

`scripts/sync-version.mjs` writes every other copy from `tauri.conf.json`:

- the root `package.json` `version`;
- `Cargo.toml` `[workspace.package] version`;
- any workspace crate that sets an explicit `version` in `[package]`
  (`version.workspace = true` is left alone);
- the matching local package entries in `Cargo.lock` (registry packages are
  never touched).

During an automated release, `scripts/prepare-semantic-release.mjs` updates
`crates/tinybots-node/tauri.conf.json`, calls `syncVersions()`, verifies
`checkVersions()` reports zero mismatches, and regenerates the third-party
notices with the same code path as `pnpm run notices`. The three desktop
notices embed the `Cargo.lock` SHA-256, which changes with every version bump,
so `refreshNotices()` writes only the notice files whose content actually
changed (normally the macOS, Windows and Linux desktop notices) and returns
them in its changed list. `@semantic-release/git` commits those notice files
along with the version files, `CHANGELOG.md` and any other changed notices, so
the Release Gate's `notices:check` passes on the release tag.
Generating notices reads installed crate metadata (`cargo metadata --offline`)
and `node_modules`, so `auto-release.yml` sets up Rust and runs
`cargo fetch --locked` before `semantic-release`; `ci.yml` does the same before
`pnpm run test:scripts`, whose regression tests run `prepareRelease` on a
fixture and check the result. `@semantic-release/git` commits the release with
this header-only message (no body):

```text
chore(release): <version>
```

Generated release notes are **never** copied into the release commit body.
They remain in `CHANGELOG.md` (committed as an asset) and in the GitHub Release
body generated by `scripts/release-assets.mjs`.

The release commit deliberately has **no** `[skip ci]` or other skip token.
GitHub Actions scans the **full** commit message (header and body) for skip
tokens such as `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`,
`[actions skip]`, and `skip-checks: true`. Because release notes come from
commit and pull-request text, putting them in the body could accidentally
suppress workflows whenever a source commit or PR contained one of those
tokens. GitHub suppresses **all** `on: push` workflows for a commit whose
message contains a skip token, including tag pushes; keeping `[skip ci]` would
stop the `vX.Y.Z` tag pushed on that commit from triggering `release.yml`. A
header-only commit message keeps notes text out of the commit that the tag
points to. To avoid re-running automation on the release commit itself without
skip tokens:

- `.github/workflows/auto-release.yml` skips its job when
  `github.event.head_commit.message` starts with `chore(release): `, so the
  release commit push does not start a second release cycle.
- `.github/workflows/ci.yml` and `.github/workflows/commits.yml` apply the same
  job-level guard on `push` events (`github.event_name != 'push' ||
  !startsWith(github.event.head_commit.message, 'chore(release): ')`), so
  release commits do not rerun CI/Commits while `pull_request` runs still run.

Do not bump version files manually in pull requests and do not tag releases by
hand. Use `version:check` locally if you need to verify consistency:

```sh
pnpm run version:check                       # fail (exit 1) if anything differs; writes nothing
pnpm run version:sync                        # write the other copies from tauri.conf.json
node scripts/sync-version.mjs --print        # print the version
node scripts/sync-version.mjs --check-tag v0.3.1
```

`version:check` runs in normal CI (`.github/workflows/ci.yml`) and in the
release gate. `--check-tag` runs unconditionally in the release gate and
assembly jobs.

## Repository ruleset and SSH deploy key setup

`main` must be protected by repository ruleset ID `31020517` on
`refs/heads/main` that preserves the required **Conventional Commits** status
check, linear history, and pull request restrictions for human contributors.
Classic branch protection must be removed/replaced; do not leave it
overlapping the ruleset, because a ruleset bypass does not override a separate
classic protection rule.

The ruleset's bypass actor is serialized as a **DeployKey wildcard**:

```json
{"actor_type":"DeployKey","actor_id":null,"bypass_mode":"always"}
```

That means **any repository write deploy key** can bypass the `main` ruleset.
Keep exactly one write deploy key on this repository; do not add extra write
deploy keys, because the wildcard matches all of them. Currently the only
write deploy key is deploy key ID `175168357`, title
`tinybots-release-deploy-key`, with `read_only=false` (read/write), scoped to
the single repository `letsopen-ai/tinybots`. The repository secret
`RELEASE_DEPLOY_KEY` holds that deploy key's private key. Never print, log or
commit the private key value. As with the ruleset, changing repository
settings/secrets is a separate operational step from code changes in this
repository.

`auto-release.yml` checks out with the SSH deploy key and keeps credentials
persisted:

```yaml
- name: Checkout
  uses: actions/checkout@v4
  with:
    fetch-depth: 0
    ssh-key: ${{ secrets.RELEASE_DEPLOY_KEY }}
    persist-credentials: true
```

`actions/checkout` installs the key and writes `core.sshCommand` into the
local git config when persisting credentials (the default). `persist-credentials: true`
is explicit because `persist-credentials: false` removes the deploy key and
SSH config at the end of checkout, and the later `semantic-release` push would
fail. `fetch-depth: 0` is required for full git history/tag analysis. An
explicit step right after checkout sets and verifies the SSH origin:

```sh
git remote set-url origin "git@github.com:${GITHUB_REPOSITORY}.git"
git remote get-url origin
```

The workflow keeps minimal permissions:

```yaml
permissions:
  contents: read
```

It does **not** request `contents: write` or `actions: write`, and it does not
use `GITHUB_TOKEN` to push. `GITHUB_TOKEN` is deliberately absent from the
`Run semantic-release` step environment, because `semantic-release` only needs
the SSH remote; if `GITHUB_TOKEN` is present it can fall back to HTTPS auth
instead of the deploy key. No Personal Access Token (PAT) is used. The push
of the release commit and `vX.Y.Z` tag is authenticated solely by the
repository-scoped write deploy key and bypasses the ruleset through the
DeployKey bypass actor.

Because the tag is pushed by a deploy key rather than `GITHUB_TOKEN` (which
GitHub blocks from triggering `on: push` workflows), the `v*` tag push
automatically starts `release.yml` via its `on: push: tags: ["v*"]` trigger.
`auto-release.yml` only validates the version/tag, checks the remote tag with
`git ls-remote`, and writes its run summary; it has no `gh workflow run`
dispatch. `release.yml` keeps `workflow_dispatch` for manual recovery and dry
runs (documented below).

## Automatic updates for end users

Releases from 0.2.0 on include automatic updates on the stable channel through
`latest.json`. The app checks after launch and every few hours and only
installs when the user chooses **Install and restart**, or when the signed-in
owner chooses **Update and restart** for that computer in the web app. The Hub
reads the same `latest.json` to show which computers have a newer version, so a
published release appears there within about 30 minutes and a yanked one stops
being offered within the same time. Users on 0.1.0 must install 0.2.0 by hand
once; see [upgrade.md](upgrade.md) for the upgrade and rollback limits.

## What `.github/workflows/release.yml` does

`.github/workflows/release.yml` is the sole builder and publisher. It runs in
two modes:

- **Publish mode:** triggered automatically by the `vX.Y.Z` tag push that
  `auto-release.yml` pushes with the SSH deploy key (`on: push: tags: ["v*"]`),
  or by `workflow_dispatch` with `tag: vX.Y.Z` and `publish=true` for manual
  recovery. Every job checks out `inputs.tag || github.ref` so the exact
  tagged commit is built and verified.
- **Dry-run mode:** triggered by a bare `workflow_dispatch` (no inputs, default
  `publish=false`) or with `publish=false`. It runs the full gate, builds,
  signing, and verification without creating or publishing a GitHub Release;
  see [Dry run](#dry-run).

```text
gate
  checkout (inputs.tag || github.ref)
  version:check, resolve tag + --check-tag, notices:check, test:scripts,
  pnpm test, cargo test --workspace
    |
    +--> macos    Apple silicon, package:macos on the hosted macos-15
    |             runner (the single runs-on line); Developer ID +
    |             notarization + updater app archive and .sig
    +--> windows  unsigned NSIS installer + updater .sig, package:windows
    +--> linux    .deb from package:linux, AppImage + updater .sig from the same tree
    |
    +--> assemble  resolve publish mode + --check-tag, verify assets and
                   signatures, generate and verify latest.json, SHA256SUMS,
                   release notes, then either dry-run artifact or draft ->
                   upload -> verify -> publish
```

Concurrency uses one group per run
(`release-<repo>-<tag-or-ref>-<run id>`) with `cancel-in-progress: false`. A
run therefore cannot block a newer tag run, and an in-flight release is never
cancelled half way through.

### Gate

- Checks out `inputs.tag || github.ref`.
- Checks every copy of the version against `tauri.conf.json`.
- Resolves the target tag (`GITHUB_REF_NAME` on tag push, `inputs.tag` when
  provided, or `v<version>` on a bare dry run), rejects `publish=true` without
  an exact `vX.Y.Z` `tag` input, and runs `node scripts/sync-version.mjs
  --check-tag "$tag"` unconditionally.
- Checks that the third-party notices match the lockfiles (`pnpm run
  notices:check`); the release commit already refreshed them during prepare.
- Runs the maintenance script tests (including `prepareRelease` notice
  regeneration and semantic-release simulations), the pnpm workspace tests, and
  `cargo test --workspace`.

Any failure stops the release before a build starts.

### macOS

- `runs-on` is one literal line, `macos-15`, the runner the owner chose.
  That line is the only place to change to use another runner from
  [macOS runner options](#macos-runner-options). There is no
  `MACOS_RELEASE_RUNNER` variable and no conditional label expression. The
  signing material always comes from repository secrets.
- The job imports the Developer ID certificate from `MACOS_CERTIFICATE_P12`
  into a temporary keychain under `$RUNNER_TEMP`, adds it to the search list
  and passes it to `package:macos` as `APPLE_SIGNING_KEYCHAIN`. The keychain
  and the decoded certificate are discarded with the runner.
- If `APPLE_API_KEY_P8` is set, it is written to a temporary `AuthKey_*.p8`
  file and passed as `APPLE_API_KEY_PATH`.
- Before the build, the job requires a Developer ID identity and a complete
  notarization credential set and fails with a clear error if either is
  missing. It never falls back to ad-hoc signing on a release run.
- Builds with the existing `pnpm run package:macos`, which builds the app,
  injects the pinned `cua-driver`, signs the helper first and the app second,
  notarizes and staples the app, builds the dmg, signs it, notarizes and
  staples it, and runs the packaging self-check.
- After signing and stapling are complete, it archives that final app as
  `tinybots_<version>_aarch64.app.tar.gz` and signs the archive with the
  updater key (`.app.tar.gz.sig`). The archive therefore contains the signed,
  notarized and stapled app, not the earlier unsigned build.
- After the build, it verifies the Developer ID authority and timestamp on the
  app and dmg, runs `codesign --verify`, and runs `xcrun stapler validate` on
  both. It also extracts the updater archive and verifies the app inside it has
  the Developer ID signature, a secure timestamp, the stapled ticket and the
  bundled `cua-driver`.

### Windows

- Builds the unsigned per-user NSIS installer with the existing
  `pnpm run package:windows` and signs the installer as the updater artifact
  (`.exe.sig`) with the updater key. There is still no Authenticode signing.
- Tests the in-app update path by running the installer with the Tauri updater
  arguments (`/P /UPDATE /R /ARGS ...` passive and `/S /UPDATE /R /ARGS ...`
  silent), then checks that it installed in place and relaunched `tinybots.exe`
  with the forwarded self-check argument.
- The generated release notes carry the SmartScreen warning.

### Linux

- Builds the `.deb` with the existing `pnpm run package:linux`, which also
  stages the pinned driver, the systemd user unit, the desktop entry and the
  licence files. It writes a per-file `.deb.sha256` beside the `.deb` for
  local use.
- `pnpm run package:linux:appimage` repacks that same verified package tree
  (`target/linux-packaging/pkg`) into the AppImage. It does not compile the
  node again and does not download the driver again. It downloads the official
  `appimagetool` release and checks its SHA-256 before using it.
- Neither file is Authenticode/code-signed. The AppImage carries a Tauri
  updater signature (`.AppImage.sig`) so it can update itself; the `.deb` has no
  updater signature and the app never offers an in-app install for a `.deb`
  install. The assembled `SHA256SUMS` is the verification path. The per-file
  `.deb.sha256` is not uploaded; the release carries one `SHA256SUMS` over all
  released assets.

### Assembly

- Downloads the build artifacts and verifies there is exactly one dmg, one
  macOS updater `.app.tar.gz`, one NSIS `.exe`, one `.deb` and one AppImage,
  plus the updater `.sig` files for the macOS archive, Windows installer and
  Linux AppImage. Every name carries the version, signatures are non-empty
  base64, and nothing unexpected is in the directory.
- Resolves publish mode (`steps.mode.outputs.publish == 'true'` for `push` on
  `v*` or `workflow_dispatch` with `publish=true` and an exact `tag`; `false`
  otherwise) and verifies `node scripts/sync-version.mjs --check-tag "$TAG"`.
- Generates `latest.json` for the stable endpoint
  `https://github.com/letsopen-ai/tinybots/releases/latest/download/latest.json`
  with `darwin-aarch64`, `windows-x86_64` and `linux-x86_64` entries pointing
  at the uploaded assets and carrying the matching signature contents.
- Verifies `latest.json` lists every platform, each URL points at an asset in
  the release directory, and each signature equals the matching `.sig` file.
- Writes `SHA256SUMS` over every released asset (including `latest.json` and
  the `.sig` files) and generates the release notes
  (`scripts/release-assets.mjs`).
- In publish mode: refuses to touch an already **published** release, removes a
  previous **draft** for the same tag, creates the draft with `--verify-tag`,
  uploads all assets (including updater artifacts, `.sig` files and
  `latest.json`), verifies the uploaded names and sizes, downloads
  `SHA256SUMS`, `latest.json` and every `.sig` file and compares them against
  the built files, and only then publishes.
- In dry-run mode: uploads the verified bundle as the `release-dry-run`
  workflow artifact and writes a summary without creating any draft or release.

## Where the files land

The exact file names come from the packaging scripts; they carry the product
name and the version from `tauri.conf.json`. For `0.4.0` they look like this:

| Platform | Asset |
| --- | --- |
| macOS arm64 | `tinybots_0.4.0_aarch64.dmg` |
| macOS arm64 updater | `tinybots_0.4.0_aarch64.app.tar.gz` and `.sig` |
| Windows x86_64 | `tinybots_0.4.0_x86_64-setup.exe` and `.sig` |
| Linux x86_64 | `tinybots_0.4.0_amd64.deb` |
| Linux x86_64 | `tinybots_0.4.0_x86_64.AppImage` and `.sig` |
| All updater | `latest.json` |
| All | `SHA256SUMS` |

Locally, the packaging scripts write under:

- `target/release/bundle/dmg/*.dmg` and
  `target/release/bundle/macos/*.app`
- `target/release/bundle/macos/*.app.tar.gz` and `.sig`
- `target/release/bundle/nsis/*.exe` and `.sig`
- `target/release/bundle/deb/*.deb` (with a local `.deb.sha256` beside it)
- `target/release/bundle/appimage/*.AppImage` and `.sig`

The assembly job runs on the hosted Ubuntu runner and does not keep a
long-lived copy. The published assets are on the GitHub Release page. The
per-platform artifacts also live on the workflow run for 14 days.

## Dry run

Run **Release** from the Actions tab on `main` (or on a branch) with **no
inputs** (leaving `tag` empty and `publish` unchecked / `false`). It runs the
same gate, the same three builds and the same asset verification, updater
signing, `latest.json` generation and checksum generation, including the macOS
signing and notarization preflight and the updater signing preflight, so a
missing secret fails the dry run too. It uploads the bundle (including updater
artifacts, `.sig` files and `latest.json`) as the `release-dry-run` workflow
artifact and writes a summary. It does **not** create a draft release and does
not publish anything.

You can also pass an existing `tag` (e.g. `v0.4.0`) while leaving `publish` set
to `false` to dry-run that exact tagged commit. A dry run is the right way to
test a packaging change, a signing secret, or the macOS path before merging.

## Retry a failed run

- **Auto release failed before pushing the release commit (or tag).** Fix the
  underlying issue (for example the deploy key/secret, the ruleset bypass, or
  a broken script) and re-run the failed **Auto release** workflow job, or
  merge a follow-up commit to `main`. A failed tag push leaves the release
  commit on `main`; see the partial-failure case below before re-running.
- **Auto release pushed the tag, but `release.yml` did not start (or a manual
  recovery is needed).** Do **not** recreate or move the tag, and do **not**
  re-run **Auto release** once the tag exists: it analyzes commits since the
  tag, finds zero commits, writes no `tag`/`version` output, and cannot start
  **Release**. First check **Actions → Release** for a run triggered by the tag
  push (there may be a short delay) and that the workflow is enabled. If no
  run started, manually run **Release** via `workflow_dispatch` with `tag` set
  to the exact `vX.Y.Z` tag and `publish` set to `true`, or equivalently:

  ```sh
  gh workflow run release.yml \
    --repo letsopen-ai/tinybots \
    --ref vX.Y.Z \
    -f tag=vX.Y.Z \
    -f publish=true
  ```

- **Partial failure between the release commit and the tag.**
  `@semantic-release/git` pushes the header-only `chore(release): X.Y.Z` commit
  to `main` first; semantic-release then creates and pushes `vX.Y.Z` on that
  commit. A failure in between can leave the release commit on `main` without
  its tag. Check `git ls-remote --tags origin refs/tags/vX.Y.Z` (the Auto
  release summary also fails with a missing-remote-tag error). Because the
  pushed head is now a `chore(release): ` commit, re-running **Auto release**
  on it is skipped by the release-commit guard; do not expect that rerun to
  create the tag. If the tag is missing and `main` still points at that
  release commit (or even if `main` has advanced past it), create and push
  `vX.Y.Z` on that exact release commit after confirming its version files
  already say `X.Y.Z`, for example:

  ```sh
  git tag vX.Y.Z <release-commit-sha>
  git push origin vX.Y.Z
  ```

  This recovery-only manual tag push triggers `release.yml` automatically; if
  no tag-triggered run starts, manually run **Release** with the exact tag and
  `publish=true` as above. Never move/retag or tag a different commit, and
  leave newer commits on `main` for the next release.
- **A build job in `release.yml` failed (transient runner or notarization
  issue).** Use **Re-run failed jobs** on that **Release** run. If a code fix
  is required, merge a `fix(...)` pull request to `main` so **Auto release**
  cuts the next patch version cleanly. Do not move or manually overwrite tags.
- **The assembly or publish step failed after the builds.** Use **Re-run
  failed jobs** on the same run. The build artifacts from that run are reused.
  The assembly removes the previous draft for that tag and recreates it, so a
  half-uploaded draft is not left behind.
- **The macOS job failed in the preflight.** Nothing was published. Add or fix
  the missing repository secret, then re-run the failed job.
- **The release is already published.** The assembly refuses to overwrite it.
  Yank it (below) or merge a fix so automation cuts the next version. Never
  retag published content.

Re-running a workflow for a tag whose release is published will fail at the
"Refuse to overwrite a published release" step by design.

## Yank a bad release

Yanking a release removes its assets from the public release page, including
`latest.json` for that tag, so new update checks stop offering it. It does not
remove copies that people already installed, which keep running the old build.
Say so in the replacement release notes and, if the problem affects data, link
[upgrade.md](upgrade.md).

To yank a published release without deleting the tag:

```sh
gh release edit v0.4.0 --draft
```

That removes it from the public release page and keeps the tag and its assets
for investigation. To delete the release and its assets entirely (the tag
stays):

```sh
gh release delete v0.4.0 --yes
```

Then merge a `fix(...)` pull request to `main` so **Auto release** cuts and
publishes the next version (`v0.4.1`). Do not reuse the same version for
different content and do not delete published tags from `main` history. The
cloud Worker is deployed separately and has no rollback command or database
downgrade; read the limits in [upgrade.md](upgrade.md) before deciding whether
a backend rollback is possible.

## Signing per platform

### macOS: Developer ID and notarization from secrets

The release workflow requires both a Developer ID Application signature and
notarization. If either is missing it stops before `package:macos` with an
error that names the missing material. An ad-hoc signature is accepted for
local builds but never for a release.

The signing steps are identical on every runner option: the certificate is
imported into a temporary keychain for the build, nothing is stored in the
repository or on a persistent runner, and the job fails instead of falling
back to an ad-hoc signature.

#### macOS runner options

The workflow has a single `runs-on:` value. The owner has decided on the
hosted `macos-15` runner (option 1); changing that one line is how another
runner would be used. These are the three honest options and their caveats.

1. **Hosted `macos-15` (chosen).** Zero maintenance, arm64, and the
   secrets-based certificate import works as written. This is what the
   workflow uses.
2. **GitHub-hosted `xcode-27` larger runner.** The TinyStats release setup
   already uses this: its run metadata shows
   `runner_group_name: "GitHub Actions"` and a `runner_name` of
   `GitHub Actions 1000002306`, so it is a GitHub-hosted larger runner, not a
   self-hosted machine. It is **not shared with `letsopen-ai/tinybots` yet**:
   those secret names do not exist there and a probe job asking for the
   `xcode-27` label stayed queued for this repository. Once the owner makes
   the runner available here, change the one `runs-on:` line to `xcode-27`.
3. **Self-hosted runner on the Mac mini.** This Mac mini already hosts
   self-hosted GitHub runners for the letsopen org and for teleframe under the
   `release-runner` user. To use it for tinybots, register a runner for this
   repository (or expose the existing one) and put its label in the one
   `runs-on:` line. Caveats: it must be an Apple-silicon Mac on macOS 13 or
   newer (the app's minimum), online and awake when the release runs, and its
   runner user must be able to sign. The secrets-based import works on a
   self-hosted macOS runner too; if you instead keep the identity in the
   runner user's login keychain, the preflight still checks it and still
   refuses an ad-hoc signature. A small Mac mini is slower than a larger
   hosted runner, and the runner host must stay patched.

The hard failure does not change with the runner: without a Developer ID
identity and a complete notarization credential set, the job stops.

#### Secrets

The macOS job reads these secrets:

| Secret | What it is |
| --- | --- |
| `MACOS_CERTIFICATE_P12` | Base64 of the exported **Developer ID Application** certificate and its private key (a `.p12` file). Create it by exporting the certificate and key from Keychain Access, then `base64 -i certificate.p12`. |
| `MACOS_CERTIFICATE_PASSWORD` | The password chosen when exporting that `.p12`. |
| `MACOS_KEYCHAIN_PASSWORD` | Any random password for the temporary build keychain the job creates. It protects only that throwaway keychain. |
| `APPLE_SIGNING_IDENTITY` | The exact Developer ID identity string, for example `Developer ID Application: Example Corp (TEAMID)`. Use `security find-identity -v -p codesigning` to read it. |

Then set **one** notarization method:

| Method | Secrets | What they are |
| --- | --- | --- |
| Apple ID | `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | The Apple ID email, an app-specific password created at <https://account.apple.com> (never the Apple ID password), and the 10-character team ID. |
| App Store Connect API key | `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_P8` | The key ID (`AuthKey_<id>.p8` file name), the issuer UUID from App Store Connect, and the contents of the `.p8` file. The workflow writes it to a temporary file. |
| Stored `notarytool` profile | `APPLE_KEYCHAIN_PROFILE` | The name of a profile created with `xcrun notarytool store-credentials`. A clean runner starts with no stored profile, so this works only when the profile is already present on the runner; Apple ID or the API key is the practical choice. |

Use one method, not several. The workflow also sets `APPLE_SIGNING_KEYCHAIN`
and `APPLE_API_KEY_PATH` internally; the owner does not create secrets for
those.

TinyStats already keeps the same material under different repository secret
names. The values can be reused here; only the names differ:

| This workflow | TinyStats | Material |
| --- | --- | --- |
| `MACOS_CERTIFICATE_P12` | `MACOS_CERTIFICATE_P12_BASE64` | Base64 Developer ID Application certificate and key. |
| `MACOS_CERTIFICATE_PASSWORD` | `MACOS_CERTIFICATE_PASS` | Password for that `.p12`. |
| `APPLE_API_KEY_P8` | `APPLE_NOTARY_API_KEY_P8` | App Store Connect `AuthKey_*.p8` contents. |
| `APPLE_API_KEY` | `APPLE_NOTARY_KEY_ID` | App Store Connect key ID. |
| `APPLE_API_ISSUER` | `APPLE_NOTARY_ISSUER_ID` | App Store Connect issuer UUID. |

This workflow additionally needs `APPLE_SIGNING_IDENTITY` and
`MACOS_KEYCHAIN_PASSWORD`, which are not part of the five TinyStats names.
The secrets are configured in this repository already, and adding them here is
independent of which runner the workflow uses.

The secrets are stored in the repository under **Settings → Secrets and
variables → Actions → Secrets**. The macOS job does not declare an
environment, so it reads repository secrets directly.

The workflow imports the `.p12` with `codesign` and `security` allowed to use
the key, sets the partition list, adds the temporary keychain to the search
list, and passes it to `package:macos` through `APPLE_SIGNING_KEYCHAIN`. The
certificate, its private key and the notarization credentials are never
printed.

#### Secrets are configured

The repository secrets are configured: `APPLE_SIGNING_IDENTITY`,
`MACOS_CERTIFICATE_P12`, `MACOS_CERTIFICATE_PASSWORD`,
`MACOS_KEYCHAIN_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_ISSUER` and
`APPLE_API_KEY_P8`. The certificate, its private key and the notarization
credentials are stored only as repository secrets and never in the repository;
no secret values are written in this document. The configured notarization
method is the App Store Connect API key.

### Updater: one Tauri keypair for all three platforms

The updater keypair is a Tauri/minisign keypair generated with
`pnpm exec tauri signer generate`. The public key is committed in
`crates/tinybots-node/tauri.conf.json`:

```json
"plugins": {
  "updater": {
    "pubkey": "…",
    "requireSignedVersion": true,
    "endpoints": [
      "https://github.com/letsopen-ai/tinybots/releases/latest/download/latest.json"
    ]
  }
}
```

The private key and its password are stored only in the repository secrets
`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. They are
never committed, printed or passed as command-line arguments: the workflow
passes them through the environment, the packaging script pipes them to
`tauri signer sign` through its environment, and `gh secret set` reads them
from files on stdin. The backup outside the repository is in
`~/Library/Application Support/tinybots-release/` (directory mode `0700`, files
mode `0600`).

The key signs the macOS app update archive, the Windows NSIS installer and the
Linux AppImage with `--app-version` set to the release version. The `.sig`
files and the generated `latest.json` are uploaded with the draft.
`requireSignedVersion` is enabled in `tauri.conf.json`, so the updater rejects a
manifest version that does not match the version bound into the signed
artifact, preventing a tampered `latest.json` from pairing a newer version with
an older signed artifact. Losing the private key or password means existing
0.2.0+ installs cannot verify future updates with this public key; keep the
backup safe and reuse an existing key instead of generating another.

### Windows: unsigned on purpose

The NSIS installer is built without signing:

```sh
pnpm run package:windows
```

The release notes tell users that the installer is unsigned, that SmartScreen
shows **Windows protected your PC**, and how to check the SHA-256 before
choosing **More info → Run anyway**. Do not add a signing step, a certificate
or a timestamp server until an owner decision replaces the unsigned policy.

What is still missing: a Windows code-signing certificate (and its private
key, and a timestamp server choice). Until one exists, the checksum is the
integrity check.

### Linux: unsigned on purpose

Neither the `.deb` nor the AppImage is code-signed. That is the owner's
decision and is normal for this kind of Linux package. The release notes and
[install-linux.md](install-linux.md) tell users to verify `SHA256SUMS` or build
from source. No GPG signing key, repository signing key or AppImage signature
is part of this pipeline.

### Mobile: the PWA, not a native app

The mobile client is the installable PWA built from `packages/web`. It is
deployed with the Hub, not attached to this release. There is no iOS or
Android build job, no Tauri mobile target and no app-store artifact. The
release notes say to open the self-hosted Hub in a phone browser and use
**Share → Add to Home Screen**.

## The release notes

`scripts/release-assets.mjs` generates the GitHub Release body. It always
states:

- what the build is and which tag it came from;
- the macOS arm64-only, unsigned-Windows and unsigned-Linux situation;
- the SmartScreen prompt and how to check the hash before running the
  Windows installer;
- the full `SHA256SUMS` block and how to verify it;
- that the desktop client connects to a self-hosted Cloudflare backend, with a
  link to [self-hosting.md](self-hosting.md);
- that the mobile path is the installable PWA;
- which platforms update in the app (macOS arm64, Windows NSIS and Linux
  AppImage), that .deb does not offer an in-app install, and that 0.1.0 users
  must install 0.2.0 by hand once;
- that there is no automatic rollback and that upgrade and rollback limits are
  in [upgrade.md](upgrade.md).

`CHANGELOG.md` is updated automatically by `@semantic-release/changelog` from
only the desktop node commits in each release. Change the GitHub Release body
template in `scripts/release-assets.mjs`, not a published release body, so the
next release carries the change.

## Repository settings and configured secrets

| Setting | Kind | Used by |
| --- | --- | --- |
| `MACOS_CERTIFICATE_P12`, `MACOS_CERTIFICATE_PASSWORD`, `MACOS_KEYCHAIN_PASSWORD` | repository secrets | macOS: Developer ID certificate import into the temporary keychain. |
| `APPLE_SIGNING_IDENTITY` | repository secret | macOS: exact Developer ID identity to sign with. |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | repository secrets | macOS notarization through Apple ID. |
| `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_P8` | repository secrets | macOS notarization through an App Store Connect API key. |
| `APPLE_KEYCHAIN_PROFILE` | repository secret | macOS notarization through a stored `notarytool` profile (runner caveat above). |
| `TAURI_SIGNING_PRIVATE_KEY` | repository secret | Tauri updater signing key content for the macOS app archive, Windows NSIS installer and Linux AppImage. The public key is in `tauri.conf.json`. |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | repository secret | Password for `TAURI_SIGNING_PRIVATE_KEY`. |
| `RELEASE_DEPLOY_KEY` | repository secret | Private key for the repository-scoped read/write SSH deploy key (deploy key ID `175168357`, title `tinybots-release-deploy-key`, `read_only=false`). Used by `auto-release.yml` checkout (`ssh-key`, `persist-credentials: true`) to push `chore(release): X.Y.Z` and `vX.Y.Z` over SSH without `GITHUB_TOKEN` or a PAT. Never print its value. |
| Repository ruleset ID `31020517` on `refs/heads/main` | repository ruleset | Bypass actor serialized as `{"actor_type":"DeployKey","actor_id":null,"bypass_mode":"always"}` lets any repository write deploy key bypass the ruleset; currently only deploy key ID `175168357` (`tinybots-release-deploy-key`, `read_only=false`) exists, so do not add other write deploy keys. Classic protection must be removed/replaced; required checks, linear history and PR restrictions remain for humans. |
| macOS runner label | one `runs-on:` line in `.github/workflows/release.yml` | Hosted `macos-15`, decided by the owner. Changing that line is how another runner would be used. It is not a repository variable. |

There is no release environment, no required-reviewer approval gate, and no
PAT. `auto-release.yml` uses only `contents: read`, requests no `actions: write`,
does not use `GITHUB_TOKEN` to push, and pushes via the SSH deploy key.
`release.yml`'s `assemble` job uses `contents: write` (and its `GITHUB_TOKEN`)
to publish the GitHub Release. An organization policy that forbids the
`contents: write` permission needed by `release.yml`'s assembly job will stop
publication.

## Limits of this pipeline

- It does not deploy the Cloudflare Worker or create Hub secrets. That is
  [deploy.md](deploy.md).
- It does not Authenticode-sign Windows artifacts or code-sign Linux packages,
  build Intel or universal macOS, or build a native mobile app. It does sign
  the updater artifacts on all three platforms.
- The macOS runner is the hosted `macos-15` runner, set by one `runs-on:`
  line; changing that line is how `xcode-27` or a self-hosted runner would be
  used.
- It does not roll back an installed client; automatic updates move the app
  forward. It does not serve prereleases on the stable update channel.
- A bare `workflow_dispatch` on `release.yml` (default `publish=false`) is a
  dry run only; `publish=true` requires an exact existing `vX.Y.Z` `tag` input
  and is kept for manual recovery. Normal automatic releases trigger
  `release.yml` from the `v*` tag push made by `auto-release.yml` with the SSH
  deploy key; auto-release does not dispatch it.
- It does not keep a copy of the release outside GitHub Releases.

## Troubleshooting

- **How to watch an automated release.** After merging a desktop PR to `main`,
  open **Actions → Auto release** first. Once it pushes the release commit and
  tag over SSH with the deploy key, the `v*` tag push automatically starts
  **Actions → Release**; there is no explicit dispatch step.
- **Auto release ran, wrote no `tag` output, and did not start Release.**
  That is normal when no commits since the last tag touch `NODE_RELEASE_PATHS`
  or when matching commits are non-releasing types (`chore`, `docs`, `ci`,
  `refactor`, `test`, etc.). Check the `Run semantic-release` step log for the
  filtered commit count.
- **Auto release failed with `EGITNOPERMISSION`, `Permission denied (publickey)`
  or protected-branch push rejection.** The push did not authenticate or bypass
  the `main` ruleset. Check that the `RELEASE_DEPLOY_KEY` secret contains the
  private key of deploy key ID `175168357` (`tinybots-release-deploy-key`,
  `read_only=false`, scoped to `letsopen-ai/tinybots`), that checkout uses
  `ssh-key: ${{ secrets.RELEASE_DEPLOY_KEY }}` with `persist-credentials: true`
  and the explicit SSH origin step (`git@github.com:letsopen-ai/tinybots.git`),
  and that repository ruleset ID `31020517` on `refs/heads/main` still has
  bypass actor `{"actor_type":"DeployKey","actor_id":null,"bypass_mode":"always"}`
  with no overlapping classic branch protection, as described in [Repository
  ruleset and SSH deploy key setup](#repository-ruleset-and-ssh-deploy-key-setup).
  `auto-release.yml` intentionally uses only `contents: read` and no
  `GITHUB_TOKEN` push; do not add `contents: write`/`actions: write`, a PAT, or
  disable protections for humans. Re-run the failed job after fixing the setting.
- **The tag exists, but `release.yml` did not start, or its run failed.** Tag
  pushes by the deploy key trigger `release.yml` automatically through
  `on: push: tags: ["v*"]`; check **Actions → Release** for a queued/triggered
  run and that the workflow is enabled. If none started, manually run **Release**
  via `workflow_dispatch` with the exact `vX.Y.Z` tag and `publish=true`
  (`gh workflow run release.yml --repo letsopen-ai/tinybots --ref vX.Y.Z -f
  tag=vX.Y.Z -f publish=true`). For a failed build/assembly job, use **Re-run
  failed jobs** on that run; do not re-run Auto release once the tag exists and
  do not move the tag.
- **The tag is missing after Auto release pushed the release commit.** Check
  `git ls-remote origin "refs/tags/vX.Y.Z"`. The release commit on `main` has
  the header-only message `chore(release): X.Y.Z` (no body and no skip token)
  and is skipped by Auto release's own guard if re-run. If the tag is missing
  and the release commit's version files already say `X.Y.Z`, create `vX.Y.Z`
  on that exact commit and push it, for example:
  `git tag vX.Y.Z <release-commit-sha> && git push origin vX.Y.Z`. That tag
  push starts `release.yml` automatically. Never retag or tag a different
  commit.
- **`version:check` fails in CI.** Someone edited `package.json`,
  `Cargo.toml` or `Cargo.lock` by hand. Run `pnpm run version:sync` and commit
  the generated files.
- **The gate says the tag does not match (`--check-tag`) or `publish=true` is
  missing `tag`.** `release.yml` refuses to publish unless `tag` is an exact
  `vX.Y.Z` matching the checked-out `tauri.conf.json`. Do not manually create
  or move tags in normal operation; let **Auto release** cut tags. For manual
  recovery, pass the exact existing tag pushed by **Auto release** to
  `workflow_dispatch` with `publish=true`.
- **Need to test packaging or secrets without publishing.** Run **Actions →
  Release** with no inputs (leaving `tag` empty and `publish` unchecked). It
  runs a full dry run and uploads `release-dry-run` without touching GitHub
  Releases.
- **macOS says the identity is missing.** Check that
  `MACOS_CERTIFICATE_P12` decodes to a `.p12` containing both the Developer ID
  Application certificate and its private key, that
  `MACOS_CERTIFICATE_PASSWORD` matches it, and that
  `APPLE_SIGNING_IDENTITY` matches the imported identity exactly.
- **macOS says the notarization material is missing.** Set exactly one method:
  `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID`, or
  `APPLE_API_KEY`/`APPLE_API_ISSUER`/`APPLE_API_KEY_P8`. A bare
  `APPLE_KEYCHAIN_PROFILE` does not work on a clean hosted runner.
- **`errSecInternalComponent` while signing.** The temporary keychain did not
  unlock. Re-run the job; if it repeats, check `MACOS_KEYCHAIN_PASSWORD` and
  that the exported `.p12` is not corrupt.
- **The macOS job stays queued.** The selected runner is not available to
  this repository. `xcode-27` is not shared with `letsopen-ai/tinybots` yet,
  and a self-hosted label needs a runner that is online for this repository.
  Use `macos-15` or fix the runner access.
- **Notarization hangs or fails.** Check the credential set and that the Apple
  Developer Program agreement is current. The notary log is printed by
  `package:macos` with secrets redacted.
- **The AppImage step cannot download `appimagetool`.** The download is
  SHA-256 checked. A proxy or firewall that blocks GitHub releases will stop
  it; set `APPIMAGE_TOOL` to a local copy of the pinned
  `appimagetool-x86_64.AppImage` if the build host has one.
- **Updater signing fails or a `.sig` is missing.** Check that
  `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` are set
  and that the private key matches the public key in `tauri.conf.json`. The
  private key and password are never printed by the workflow.
- **Assembly says an expected asset is missing.** The build job produced a
  differently named file or did not upload it. Check that job's log and the
  `package:*` output.
- **Assembly refuses to publish.** The tag already has a published release.
  Yank it or merge a fix so **Auto release** cuts the next version; do not
  overwrite published content.
