# Release process

This is the one place to read for cutting a tinybots desktop release: what is
tagged, what runs, where the files land, how to retry, how to yank a bad
release, and which signing material the repository secrets provide.

The repository is `letsopen-ai/tinybots`. The desktop client is `tinybots`; the
Rust crate is `crates/tinybots-node` and the packages are scoped `@tinybots/*`.

The release workflow is `.github/workflows/release.yml`. It is the only path
that publishes. Nothing in this document is a substitute for the workflow; if
the two disagree, the workflow wins and this page is a bug.

Version bumps and `CHANGELOG.md` are maintained by Release Please in
`.github/workflows/release-please.yml`. That workflow opens and updates a
release pull request only; it never tags or publishes. Publishing stays with
the tag-triggered `release.yml`.

## Decisions this process implements

Recorded by the owner on 21 December 2026, including the macOS runner choice
confirmed after the first dry run. They are final for this pipeline.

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
  only; prereleases are not offered as updates.

The pipeline reflects these decisions. It does not add Intel or universal
macOS builds, a Windows signature, a Linux signature, or mobile targets.

## Conventional commits

Release Please reads Conventional Commits on `main` to choose the next version
and write `CHANGELOG.md`, so commit messages and pull request titles must
follow [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<optional-scope>)!: <description>
```

- **Types:** `feat`, `fix`, `perf`, `refactor`, `docs`, `style`, `test`,
  `build`, `ci`, `chore`, `revert`.
- **Scope:** optional. Use the area touched, for example `web`, `cloud`,
  `node`, `desktop`, `release`; comma-separated scopes such as
  `feat(cloud,node): ...` are already used in this repository.
- **Description:** lower-case first word, no trailing period, and the whole
  first line at most 120 characters.
- **Breaking change:** put `!` after the type/scope (`feat(api)!: ...`) or add a
  `BREAKING CHANGE:` footer. While tinybots is on `0.x`,
  `bump-minor-pre-major` keeps breaking changes in a minor release instead of
  jumping to `1.0.0`.
- Body and footer paragraph line length is not enforced: GitHub squash commits
  and PR descriptions often arrive as one long line per paragraph. The header
  rules above are still enforced.
- Release Please treats `feat` as a minor bump, `fix` and `perf` as patch
  bumps, and breaking changes as minor while on `0.x`. Other types such as
  `docs`, `ci`, `chore` and `test` do not bump the version on their own.

Pull requests are squash-merged, so **the pull request title becomes the commit
on `main`**. The stable CI check name is `Conventional Commits`
(`.github/workflows/commits.yml`):

- on `pull_request` it checks the PR title and every commit in the PR. It runs
  for `opened`, `synchronize`, `reopened` and `edited`, so editing a PR title
  re-checks it without needing a new push;
- on `push` to `main` it checks only the landing commit (`head_commit`). Older
  history on `main` predates this rule and is deliberately not re-checked.

The rules live in `commitlint.config.mjs` (based on
`@commitlint/config-conventional`; commitlint is pinned in `devDependencies`
and `pnpm-lock.yaml`) and are covered by
`scripts/test/commitlint-config.test.mjs`. Check locally with:

```sh
printf '%s\n' "feat(web): add the thing" | pnpm exec commitlint --verbose
pnpm exec commitlint --from origin/main --to HEAD --verbose
```

No branch protection or ruleset is configured today. After the CI change is
merged, make the `Conventional Commits` check required on `main` in GitHub
repository settings; until then it reports failures but does not block merges.

## Version: one source of truth

`crates/*/tauri.conf.json` is the source of truth. Today that is
`crates/tinybots-node/tauri.conf.json` (its `"version"` field).

Why the Tauri config and not `package.json`:

- The Tauri bundler reads `tauri.conf.json` to stamp the app and dmg.
- `scripts/package-macos.mjs` reads the version from `tauri.conf.json`
  directly, and `scripts/package-windows.mjs` and `scripts/package-linux.mjs`
  read it through `packageVersion()` in `scripts/cua-driver-release.mjs`.
- The root `package.json` is private and is not what the installers are built
  from. Choosing it would mean rewriting the packaging scripts to read it,
  which is a larger change and a second place for the two values to drift.

`scripts/sync-version.mjs` writes every other copy from that value:

- the root `package.json` `version`;
- `Cargo.toml` `[workspace.package] version`;
- any workspace crate that sets an explicit `version` in `[package]`
  (`version.workspace = true` is left alone);
- the matching local package entries in `Cargo.lock` (registry packages are
  never touched).

The script discovers the Tauri crate (`crates/*/tauri.conf.json`), the
workspace members in `Cargo.toml` (`crates/tinybots-protocol` and
`crates/tinybots-node` today) and their package names from the repository, so a
crate or product rename does not require editing it. That is why it kept
working across the `tinybot` → `tinybots` rename.

```sh
pnpm run version:sync     # write the other copies from tauri.conf.json
pnpm run version:check    # fail (exit 1) if anything differs; writes nothing
node scripts/sync-version.mjs --print        # print the version
node scripts/sync-version.mjs --check-tag v0.3.0
```

`version:check` runs in normal CI (`.github/workflows/ci.yml`) and in the
release gate. `--check-tag` also runs in the release gate on a tag push, so a
`v0.3.1` tag on a `0.3.0` tree fails before anything is built.

The source of truth does not change, but nobody bumps it by hand: Release
Please updates `crates/tinybots-node/tauri.conf.json` and every other copy in
one release pull request. `scripts/sync-version.mjs` remains the checker and
repair tool, and `pnpm run version:sync` must produce the same copies. The
release-please config maps each copy explicitly:

- `package.json` — the `node` release strategy's own updater;
- `crates/tinybots-node/tauri.conf.json` — JSON extra file, `$.version`;
- `Cargo.toml` — TOML extra file, `$.workspace.package.version`;
- `Cargo.lock` — two TOML extra-file filters updating only the local
  `tinybots-node` and `tinybots-protocol` package entries (registry packages
  are never touched).

`scripts/test/release-please-config.test.mjs` loads the real config and
manifest, runs release-please 17.3.0 (the version bundled by the pinned action)
against a temporary copy, applies its update, and asserts every version file
is byte-for-byte what `version:sync` writes and that `version:check` and
`--check-tag` pass. If a version copy is added later, update the release-please
config and that test together. Do not edit `tauri.conf.json` or any generated
copy by hand in a normal PR; change code and commits and let Release Please
open the version PR. For local experiments, `pnpm run version:sync` still
repairs drift.

## Release Please (changelog and version PRs)

`release-please-config.json` and `.release-please-manifest.json` configure a
single root package named `tinybots`:

- release type `node`, changelog `CHANGELOG.md`, tags `vX.Y.Z`
  (`include-component-in-tag: false`, `include-v-in-tag: true`), matching the
  existing `v0.3.1` tag and the release gate's tag format;
- `bump-minor-pre-major: true`: while on `0.x`, features and breaking changes
  bump the minor (`0.3.1` + `feat` → `0.4.0`), fixes bump the patch;
- the version files listed in [Version: one source of truth](#version-one-source-of-truth);
- manifest records the last released version (`{".": "0.3.1"}` when this
  flow was introduced, matching tag `v0.3.1`). Commits already on `main` after
  that tag (including `e94a6d7 feat(cloud,node): ...`) make the first release
  PR a `0.4.0` minor release, not `0.3.2`.

`.github/workflows/release-please.yml` runs on pushes to `main`. It uses
`googleapis/release-please-action` pinned to v4.4.1 (commit
`5c625bfb5d1ff62eadeeb3772007f7f66fdcf071`, which bundles release-please
17.3.0) with `skip-github-release: true`; the config also sets
`skip-github-release: true`. The workflow has only `contents: write` (push the
release branch) and `pull-requests: write` (open/update the PR), and uses the
built-in `GITHUB_TOKEN` with `concurrency: release-please-<ref>` and
`cancel-in-progress: false`.

**It runs in PR-only mode by design.** A tag or GitHub Release created with
`GITHUB_TOKEN` does not trigger other workflows. If release-please created the
`vX.Y.Z` tag itself, the `Release` workflow would never start, leaving an
empty or unsigned release. This repository has no PAT or GitHub App token for
release-please. Release Please therefore only opens or updates a release PR
(`chore(main): release X.Y.Z`) containing `CHANGELOG.md`,
`.release-please-manifest.json` and the version files. The tag-triggered
`release.yml` remains the only builder, signer and publisher; the owner (or
assistant) pushes the tag after merging the release PR. `CHANGELOG.md` is the
repository changelog maintained by Release Please; the GitHub Release body is
still generated from `scripts/release-assets.mjs` when `release.yml` runs.

The workflow first checks that the manifest's current version has its
matching tag, and skips release-please until it does. This avoids a duplicate
release PR in the window after a release PR is merged and before its tag is
pushed: without the check, release-please would still see the old tag and
compute the next release from the old baseline. In steady state the manifest
version has its tag; right after merging a release PR the workflow logs a
notice and waits for the tag push, then resumes on the next push to `main`.

Before running release-please, the workflow also clears `autorelease: pending`
from merged release PRs whose matching `vX.Y.Z` tag already exists
(`scripts/release-please-cleanup.mjs`, covered by
`scripts/test/release-please-cleanup.test.mjs`). In normal mode release-please
removes that label itself when it creates the release; with
`skip-github-release` that path never runs, and release-please 17.3.0 refuses
to open another release PR while a merged release PR still has the pending
label. Clearing it once the tag exists — the same boundary the preflight uses
— lets the next push to `main` open the next release PR.

Because release-please opens and updates its PR with `GITHUB_TOKEN`, GitHub
does not start CI workflows for those `pull_request` events. After
release-please opens or updates a release PR, close and reopen it (or run the
checks locally) to run `Conventional Commits`, `version:check` and the tests on
the final tree before merging. The tag-triggered `release.yml` gate checks the
version, tag, notices and tests again before building.

## Cutting a release

1. Merge changes to `main` as conventional commits (squash-merge PRs with
   conventional titles; see [Conventional commits](#conventional-commits)).
   Do not bump the version or edit `CHANGELOG.md` by hand.

2. The **Release Please** workflow runs on the push to `main` and opens or
   updates a release pull request titled `chore(main): release X.Y.Z`. It
   computes `X.Y.Z` from the conventional commits since the last release tag
   and updates `CHANGELOG.md`, `.release-please-manifest.json`,
   `crates/tinybots-node/tauri.conf.json`, root `package.json`, `Cargo.toml`
   and `Cargo.lock`. On the first run after this setup, with the baseline at
   `v0.3.1` and feat commits already on `main`, it opens `0.4.0`
   (`chore(main): release 0.4.0`).

3. Review the release PR. Check that the proposed version matches the commits
   (`feat` → minor, `fix`/`perf` → patch, breaking → minor while on `0.x`),
   read `CHANGELOG.md`, and confirm `version:check` passes. CI does not run
   automatically on PRs opened or updated with `GITHUB_TOKEN`; close and
   reopen the release PR to trigger it, or run the checks locally:

   ```sh
   pnpm install --frozen-lockfile
   pnpm run version:check
   pnpm run test:scripts
   pnpm test
   ```

   Squash-merge the release PR with its conventional title so the landing
   commit on `main` stays a valid `chore(main): release X.Y.Z` commit.

4. Merge the release PR to `main`. This updates the version files, changelog
   and manifest, but **does not publish anything**. The Release Please
   workflow skips this push until the matching tag exists.

5. Immediately tag the merged commit on `main` and push the tag:

   ```sh
   git checkout main
   git pull --ff-only
   node scripts/sync-version.mjs --print   # confirm the version, e.g. 0.4.0
   git tag -a v0.4.0 -m "tinybots 0.4.0"
   git push origin v0.4.0
   ```

   The tag must be exactly `v` plus the version in `tauri.conf.json`; the
   gate refuses anything else.

   Pushing the `v*` tag is the owner's action (or the assistant's with
   repository write access): only admin/write collaborators can push tags, and
   that push is the only trigger that starts `release.yml`. Release Please
   does not tag or publish because a tag created with `GITHUB_TOKEN` would not
   trigger `release.yml`. There is no tag ruleset configured today.

6. Watch the **Release** workflow (not Release Please). Once every gate and
   the post-upload verification pass, a pushed `v*` tag builds, signs (macOS)
   and publishes without further manual steps; there is no approval or
   environment gate. The workflow creates a **draft** release, uploads every
   asset, verifies the uploaded set and the checksums using its own generated
   release notes, and only then publishes it.

7. After it publishes, install from the release page and check
   `SHA256SUMS` before installing. Confirm the macOS app opens and the window
   works, and that the Windows installer and Linux packages install on the
   platforms you can reach.

Releases from 0.2.0 on include automatic updates on the stable channel through
`latest.json`. The app checks after launch and every few hours and only installs
when the user chooses **Install and restart**, or when the signed-in owner
chooses **Update and restart** for that computer in the web app. The Hub reads
the same `latest.json` to show which computers have a newer version, so a
published release appears there within about 30 minutes and a yanked one stops
being offered within the same time. Users on 0.1.0 must install 0.2.0
by hand once; see [upgrade.md](upgrade.md) for the upgrade and rollback limits.

Cloud deploys are independent of desktop releases. Neither Release Please nor
the tag-triggered Release workflow deploys the Cloudflare Worker or creates
Hub secrets; deploy cloud changes separately as described in
[deploy.md](deploy.md).

## What the workflow does

The **Release** workflow (`.github/workflows/release.yml`) runs on a pushed
`v*` tag. `workflow_dispatch` is a dry run and never creates or publishes a
release; see [Dry run](#dry-run). The separate Release Please workflow is
described above and never publishes.

```text
gate
  version:check, --check-tag, notices:check, test:scripts,
  pnpm test, cargo test --workspace
    |
    +--> macos    Apple silicon, package:macos on the hosted macos-15
    |             runner (the single runs-on line); Developer ID +
    |             notarization + updater app archive and .sig
    +--> windows  unsigned NSIS installer + updater .sig, package:windows
    +--> linux    .deb from package:linux, AppImage + updater .sig from the same tree
    |
    +--> assemble  verify assets and signatures, generate and verify latest.json,
                   SHA256SUMS, release notes, draft release, upload, verify, publish
```

Concurrency uses one group per run
(`release-<repo>-<ref>-<run id>`) with `cancel-in-progress: false`. A run
therefore cannot block a newer tag run, and an in-flight release is never
cancelled half way through.

### Gate

- Checks every copy of the version against `tauri.conf.json`.
- On a tag push, checks that the tag is `v<version>`.
- Checks that the third-party notices match the lockfiles.
- Runs the maintenance script tests, the pnpm workspace tests, and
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
  `tinybots_<version>_aarch64.app.tar.gz` and signs the archive with the updater key
  (`.app.tar.gz.sig`). The archive therefore contains the signed, notarized and
  stapled app, not the earlier unsigned build.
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
- Generates `latest.json` for the stable endpoint
  `https://github.com/letsopen-ai/tinybots/releases/latest/download/latest.json`
  with `darwin-aarch64`, `windows-x86_64` and `linux-x86_64` entries pointing at
  the uploaded assets and carrying the matching signature contents.
- Verifies `latest.json` lists every platform, each URL points at an asset in
  the release directory, and each signature equals the matching `.sig` file.
- Writes `SHA256SUMS` over every released asset (including `latest.json` and
  the `.sig` files) and generates the release notes
  (`scripts/release-assets.mjs`).
- On a tag push: refuses to touch an already **published** release, removes a
  previous **draft** for the same tag, creates the draft, uploads all assets
  (including updater artifacts, `.sig` files and `latest.json`), verifies the
  uploaded names and sizes, downloads `SHA256SUMS` and `latest.json` and checks
  them against the built files, and only then publishes.
- Declares no environment and needs no reviewer approval: only a write-access
  collaborator can push the tag, and that push is the owner's publishing
  action.

## Where the files land

The exact file names come from the packaging scripts; they carry the product
name and the version from `tauri.conf.json`. For `0.3.0` they look like this:

| Platform | Asset |
| --- | --- |
| macOS arm64 | `tinybots_0.3.0_aarch64.dmg` |
| macOS arm64 updater | `tinybots_0.3.0_aarch64.app.tar.gz` and `.sig` |
| Windows x86_64 | `tinybots_0.3.0_x86_64-setup.exe` and `.sig` |
| Linux x86_64 | `tinybots_0.3.0_amd64.deb` |
| Linux x86_64 | `tinybots_0.3.0_x86_64.AppImage` and `.sig` |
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
long-lived copy. The published assets are on the GitHub Release page. On a
tag run, the per-platform artifacts also live on the workflow run for 14 days.

## Dry run

Run **Release** from the Actions tab on `main` (or on a branch) with
`workflow_dispatch`. It runs the same gate, the same three builds and the same
asset verification, updater signing, `latest.json` generation and checksum
generation, including the macOS signing and notarization preflight and the
updater signing preflight, so a missing secret fails the dry run too. It
uploads the bundle (including updater artifacts, `.sig` files and `latest.json`)
as the `release-dry-run` workflow artifact and writes a summary. It does **not**
create a draft release and does not publish anything.

The dry run derives the tag as `v<version>` from the checked-out tree. It does
not need a tag to exist, it declares no environment and it waits for no
approval. It never holds up a real release.

A dry run is the right way to test a packaging change, a signing secret, or
the macOS path before tagging.

## Retry a failed run

- **A build job failed.** Fix the problem on `main` in a new commit. If the
  version did not change, delete the tag and re-tag the fixed commit; if a
  release was already published, bump the version instead (never move a
  published tag).
- **The assembly or publish step failed after the builds.** Use **Re-run
  failed jobs** on the same run. The build artifacts from that run are reused.
  The assembly removes the previous draft for that tag and recreates it, so a
  half-uploaded draft is not left behind.
- **The workflow never started or the gate failed.** Nothing was published.
  Fix and push a new tag for a new version, or delete and re-push the tag if
  the tag itself was wrong.
- **The macOS job failed in the preflight.** Nothing was published. Add or fix
  the missing repository secret, then re-run the failed job (or push the tag
  again if the run is gone).
- **The release is already published.** The assembly refuses to overwrite it.
  Yank it (below) or bump the version. Never retag published content.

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
gh release edit v0.1.1 --draft
```

That removes it from the public release page and keeps the tag and its assets
for investigation. To delete the release and its assets entirely (the tag
stays):

```sh
gh release delete v0.1.1 --yes
```

To remove the tag as well, and only if the release is gone:

```sh
git push origin :refs/tags/v0.1.1
git tag -d v0.1.1
```

Then fix the problem and publish the next version. Do not reuse the same
version for different content. The cloud Worker is deployed separately and
has no rollback command or database downgrade; read the limits in
[upgrade.md](upgrade.md) before deciding whether a backend rollback is
possible.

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
   newer (the app's minimum), online and awake when the tag is pushed, and its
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
an older signed artifact. Losing the
private key or password means existing 0.2.0+ installs cannot verify future
updates with this public key; keep the backup safe and reuse an existing key
instead of generating another.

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

`scripts/release-assets.mjs` generates the release body. It always states:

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

Change the template in `scripts/release-assets.mjs`, not a published release
body, so the next release carries the change.

## What is configured before the first real tag

1. The macOS runner is decided: hosted `macos-15`. Changing the single
   `runs-on:` line is how another runner would be used.
2. A **Developer ID Application** certificate and its private key are stored
   in the repository secrets `MACOS_CERTIFICATE_P12`,
   `MACOS_CERTIFICATE_PASSWORD` and `MACOS_KEYCHAIN_PASSWORD`.
3. The exact identity string is stored in `APPLE_SIGNING_IDENTITY`.
4. The App Store Connect API key notarization set is stored in
   `APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_KEY_P8`.
5. The Tauri updater signing key and its password are stored in the repository
   secrets `TAURI_SIGNING_PRIVATE_KEY` and
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The matching public key is in
   `crates/tinybots-node/tauri.conf.json` under `plugins.updater.pubkey`.
6. Recommended: tag protection for `v*` so only maintainers can push a release
   tag. There is no tag ruleset configured today; only admin/write
   collaborators can push tags, which is why the tag push itself is the
   owner's publishing action.

No Windows Authenticode or Linux code-signing material is needed, because those
packages are unsigned by decision. The updater key signs update artifacts on
all three platforms.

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
| macOS runner label | one `runs-on:` line in `.github/workflows/release.yml` | Hosted `macos-15`, decided by the owner. Changing that line is how another runner would be used. It is not a repository variable. |
| `GITHUB_TOKEN` (built-in) | workflow token | Release Please: `contents: write` and `pull-requests: write` to push the release branch and open/update the release PR. No PAT or GitHub App token is configured. |
There is no release environment and no required-reviewer approval gate. There
is no `MACOS_RELEASE_RUNNER` variable and no other repository variable;
the runner is the single `runs-on:` line above. The workflow needs
`contents: write` on the assembly job to create the release.
That permission is declared in the workflow; an organisation policy that
forbids it will stop publication.

Tag protection for `v*` is recommended so only maintainers can push a release
tag. There is no tag ruleset configured today; pushing a `v*` tag already
requires admin/write access, which only the repository owner holds. Protect
the tag, not the ability to create drafts.

No branch protection or ruleset is configured today either. After the
Conventional Commits CI change lands, make the stable `Conventional Commits`
check required on `main` in repository settings so non-conventional PR titles
and commits cannot be merged. That is repository-side enforcement, separate
from the workflow itself.

## Limits of this pipeline

- Version bumps and `CHANGELOG.md` are prepared by Release Please in a release
  PR. Release Please does not tag or publish; merging its PR requires the
  owner (or assistant with write access) to push the matching `vX.Y.Z` tag to
  start the Release workflow.
- Release Please uses `GITHUB_TOKEN`. Its release PRs do not trigger CI
  automatically, and tags/releases created with `GITHUB_TOKEN` would not
  trigger `release.yml`; no PAT or GitHub App token is configured.
- It does not deploy the Cloudflare Worker or create Hub secrets; cloud
  deploys are independent of desktop releases. That is [deploy.md](deploy.md).
- It does not Authenticode-sign Windows artifacts or code-sign Linux packages,
  build Intel or universal macOS, or build a native mobile app. It does sign
  the updater artifacts on all three platforms.
- The macOS runner is the hosted `macos-15` runner, set by one `runs-on:`
  line; changing that line is how `xcode-27` or a self-hosted runner would be
  used.
- It does not roll back an installed client; automatic updates move the app
  forward. It does not serve prereleases on the stable update channel.
- It does not publish on `workflow_dispatch`; that path is a dry run only.
- It does not keep a copy of the release outside GitHub Releases.

## Troubleshooting

- **`Conventional Commits` fails on a PR.** The PR title (which becomes the
  squash commit on `main`) or one of the PR commits is not a valid
  Conventional Commit. Rename the PR, or reword the offending commit with an
  interactive rebase and force-push the branch; see
  [Conventional commits](#conventional-commits). The main-branch run checks
  only the landing commit, never old history.
- **Release Please did not open or update a PR.** Read the Release Please
  workflow log. Right after merging a release PR it intentionally waits until
  the tag for `.release-please-manifest.json` exists; push that tag. A merged
  release PR left with `autorelease: pending` makes release-please 17.3.0 abort
  with "There are untagged, merged release PRs outstanding"; the workflow's
  cleanup step removes that label once the matching tag exists, so push a
  commit to `main` (or remove the label by hand) after the tag is in place.
  Otherwise check that the push landed on `main`, that the manifest's tag
  exists, and that the workflow has `contents: write` and `pull-requests: write`.
- **The release PR has no CI results.** PRs opened or updated with
  `GITHUB_TOKEN` do not start `pull_request` workflows. Close and reopen the
  release PR, or run the checks locally, before merging it.
- **A duplicate release PR appeared after merging a release PR.** The matching
  `vX.Y.Z` tag was not pushed yet, so Release Please computed the next release
  from the old tag. Push the missing tag on the merged main commit and close
  the duplicate PR and branch; the next push to `main` computes from the
  pushed tag. Always push the tag immediately after merging the release PR.
- **Pushing the tag did not start the Release workflow.** Tags pushed with
  `GITHUB_TOKEN` (for example from inside a workflow) do not trigger other
  workflows. Push the tag from an owner/assistant checkout with repository
  write access, then check the **Release** workflow run.
- **`version:check` fails in CI.** Someone edited `package.json`,
  `Cargo.toml`, `Cargo.lock` or `tauri.conf.json` by hand. Run
  `pnpm run version:sync` and commit the generated files. If it fails on a
  release PR, treat it as a release-please config bug: update
  `release-please-config.json` and `scripts/test/release-please-config.test.mjs`
  rather than editing generated copies.
- **The gate says the tag does not match.** The tag is not `v` plus
  `tauri.conf.json`'s version. Delete the tag and create it from the right
  commit, or bump the version.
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
  Yank it or bump the version; do not overwrite published content.
