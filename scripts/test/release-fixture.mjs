// Shared fixture for release-preparation tests.
//
// It builds a small but real tree: the repository's manifests, lockfiles,
// license store, notice inputs and release scripts are copied (or linked) so
// prepareRelease() can run the real third-party notice generation without
// copying the whole repository for every test.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Files needed to bump versions, regenerate every notice and run
// semantic-release against the fixture.
export const FIXTURE_FILES = [
  ".releaserc.json",
  "package.json",
  "Cargo.toml",
  "Cargo.lock",
  "pnpm-lock.yaml",
  "crates/tinybots-protocol/Cargo.toml",
  "crates/tinybots-node/Cargo.toml",
  "crates/tinybots-node/tauri.conf.json",
  "crates/tinybots-node/cua-driver.pin.json",
  "crates/tinybots-node/cua-driver.pin.windows.json",
  "crates/tinybots-node/cua-driver.pin.linux.json",
  "crates/tinybots-node/cua-driver-LICENSE",
  "crates/tinybots-node/ui/FONT-LICENSE.txt",
  "crates/tinybots-node/THIRD_PARTY_NOTICES.md",
  "crates/tinybots-node/packaging/windows/THIRD_PARTY_NOTICES.md",
  "crates/tinybots-node/packaging/linux/THIRD_PARTY_NOTICES.md",
  "packages/web/THIRD_PARTY_NOTICES.md",
  "packages/web/public/THIRD_PARTY_NOTICES.md",
  "packages/web/public/fonts/FONT-LICENSE.txt",
  "packages/cloud/THIRD_PARTY_NOTICES.md",
  "scripts/sync-version.mjs",
  "scripts/notices.mjs",
  "scripts/release-scope.mjs",
  "scripts/semantic-release-node.mjs",
  "scripts/prepare-semantic-release.mjs",
  "scripts/semantic-release-result.mjs",
];

export const FIXTURE_DIRS = ["third-party-licenses"];

export function writeFixtureFile(root, relativePath, content) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  return target;
}

export function linkNodeModules(root) {
  const target = path.join(root, "node_modules");
  if (fs.existsSync(target)) return target;
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules"),
    target,
    process.platform === "win32" ? "junction" : "dir",
  );
  return target;
}

// Copy the real release inputs and create the tiny Rust targets cargo metadata
// needs to resolve the workspace. The notice generator reads dependency
// sources from the local Cargo registry cache, not from these crate stubs.
export function populateReleaseFixture(root) {
  for (const relativePath of FIXTURE_FILES) {
    const source = path.join(REPO_ROOT, relativePath);
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  for (const relativePath of FIXTURE_DIRS) {
    fs.cpSync(path.join(REPO_ROOT, relativePath), path.join(root, relativePath), {
      recursive: true,
    });
  }
  // Manifests point at these targets; cargo metadata only needs them to exist.
  for (const relativePath of [
    "crates/tinybots-protocol/src/lib.rs",
    "crates/tinybots-node/src/lib.rs",
    "crates/tinybots-node/src/main.rs",
  ]) {
    const target = path.join(root, relativePath);
    if (fs.existsSync(target)) continue;
    writeFixtureFile(root, relativePath, "// Stub target for cargo metadata in release tests.\n");
  }
  linkNodeModules(root);
}
