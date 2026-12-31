import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

import {
  assertTagMatches,
  checkVersions,
  inspectVersions,
  readReleaseIdentity,
  syncVersions,
} from "../sync-version.mjs";

// Pinned to the same release-please version bundled by
// googleapis/release-please-action v4.4.1 (see the workflow).
const require = createRequire(import.meta.url);
const { Errors, Manifest } = require("release-please");
const { TagName } = require("release-please/build/src/util/tag-name.js");

const ROOT = path.resolve(import.meta.dirname, "../..");
const CONFIG_FILE = "release-please-config.json";
const MANIFEST_FILE = ".release-please-manifest.json";
const TAG_SHA = "7ce003d9fa21ef0ae8079b600c6793719f2dcb7f";

function read(root, relative) {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function copyMatching(source, destination, keep) {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      copyMatching(from, to, keep);
    } else if (keep(from)) {
      fs.mkdirSync(destination, { recursive: true });
      fs.copyFileSync(from, to);
    }
  }
}

// Copy only the files release-please reads or updates. Paths come from the
// real repository so the updater config is exercised against the real layout.
function copyFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-release-please-"));
  for (const relative of [
    "package.json",
    "Cargo.toml",
    "Cargo.lock",
    CONFIG_FILE,
    MANIFEST_FILE,
  ]) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(ROOT, relative), file);
  }
  copyMatching(
    path.join(ROOT, "crates"),
    path.join(root, "crates"),
    (file) => ["Cargo.toml", "tauri.conf.json"].includes(path.basename(file)),
  );
  return root;
}

function fixtureVersionFiles() {
  const files = ["package.json", "Cargo.toml", "Cargo.lock"];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (["Cargo.toml", "tauri.conf.json"].includes(entry.name)) {
        files.push(path.relative(ROOT, file));
      }
    }
  };
  walk(path.join(ROOT, "crates"));
  return files;
}

function semver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(match, `unexpected version: ${version}`);
  return match.slice(1).map(Number);
}

function nextVersion(base, bump) {
  const [major, minor, patch] = semver(base);
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  // bump-minor-pre-major: while at 0.x, features and breaking changes bump
  // the minor instead of releasing 1.0.0.
  if (major === 0) return `0.${minor + 1}.0`;
  return `${major + 1}.0.0`;
}

function fakeGitHub(root, { baseline, messages }) {
  const commits = [
    ...messages.map((message, index) => ({
      sha: (index + 1).toString(16).padStart(40, "a"),
      message: `${message}\n`,
      files: [],
    })),
    {
      sha: TAG_SHA,
      message: `chore(release): bump version to ${baseline} (#254)\n`,
      files: [],
      pullRequest: {
        number: 254,
        headBranchName: "chore/release",
        title: `chore(release): bump version to ${baseline} (#254)`,
        labels: ["autorelease: pending"],
      },
    },
  ];
  const api = {
    repository: { owner: "letsopen-ai", repo: "tinybots", defaultBranch: "main" },
    async getFileContentsOnBranch(relative) {
      const file = path.join(root, relative);
      if (!fs.existsSync(file)) throw new Errors.FileNotFoundError(relative);
      const text = fs.readFileSync(file, "utf8");
      return { content: text, parsedContent: text, sha: "0".repeat(40) };
    },
    async getFileJson(relative, branch) {
      return JSON.parse((await api.getFileContentsOnBranch(relative, branch)).parsedContent);
    },
    async *releaseIterator() {
      yield { tagName: `v${baseline}`, name: `v${baseline}`, sha: TAG_SHA, notes: "" };
    },
    async *tagIterator() {
      yield { name: `v${baseline}`, sha: TAG_SHA };
    },
    async *mergeCommitIterator() {
      yield* commits;
    },
    async *pullRequestIterator() {},
  };
  return api;
}

async function simulateReleasePullRequest(messages) {
  const root = copyFixture();
  const control = copyFixture();
  try {
    const baseline = JSON.parse(read(root, MANIFEST_FILE))["."];
    const github = fakeGitHub(root, { baseline, messages });
    const manifest = await Manifest.fromManifest(github, "main");

    // These are the config values that make this the single root package with
    // vX.Y.Z tags, 0.x minor bumps and PR-only operation.
    const parsed = manifest.repositoryConfig["."];
    assert.equal(Object.keys(manifest.repositoryConfig).length, 1);
    assert.equal(parsed.releaseType, "node");
    assert.equal(parsed.packageName, "tinybots");
    assert.equal(parsed.changelogPath, "CHANGELOG.md");
    assert.equal(parsed.bumpMinorPreMajor, true);
    assert.equal(parsed.includeComponentInTag, false);
    assert.equal(parsed.skipGithubRelease, true);
    assert.equal(parsed.includeVInTag, true);

    const pullRequests = await manifest.buildPullRequests();
    assert.equal(pullRequests.length, 1, "expected exactly one release pull request");
    const pullRequest = pullRequests[0];

    for (const update of pullRequest.updates) {
      const file = path.join(root, update.path);
      const exists = fs.existsSync(file);
      if (!exists && !update.createIfMissing) continue;
      assert.equal(typeof update.updater.updateContent, "function", update.path);
      const before = exists ? fs.readFileSync(file, "utf8") : undefined;
      const after = await update.updater.updateContent(before);
      assert.equal(typeof after, "string", update.path);
      write(root, update.path, after);
    }

    // Control: apply the only edit a human/release process makes to the source
    // of truth (tauri.conf.json), then run the repository's version sync.
    const tauriPath = path.join(control, "crates/tinybots-node/tauri.conf.json");
    const tauri = JSON.parse(fs.readFileSync(tauriPath, "utf8"));
    const next = pullRequest.version.toString();
    tauri.version = next;
    fs.writeFileSync(tauriPath, `${JSON.stringify(tauri, null, 2)}\n`);
    syncVersions(control);

    // Every version copy updated by release-please must equal what
    // `pnpm run version:sync` writes for the same version.
    for (const relative of fixtureVersionFiles()) {
      assert.equal(
        read(root, relative),
        read(control, relative),
        `${relative} differs between release-please and pnpm run version:sync`,
      );
    }

    const report = checkVersions(root);
    assert.equal(report.version, next);
    assert.deepEqual(report.mismatches, []);
    assert.equal(assertTagMatches(`v${next}`, report.version), `v${next}`);
    assert.equal(new TagName(pullRequest.version).toString(), `v${next}`);
    assert.deepEqual(JSON.parse(read(root, MANIFEST_FILE)), { ".": next });
    assert.equal(pullRequest.title.toString(), `chore(main): release ${next}`);
    assert.match(read(root, "CHANGELOG.md"), new RegExp(`^## \\[${next.replaceAll(".", "\\.")}\\]`, "m"));

    // The control only changed tauri.conf.json before syncing; release-please
    // must not leave any other copy behind, including explicit crate versions.
    const controlSites = inspectVersions(control).sites.map((site) => site.file);
    assert.ok(controlSites.includes("package.json"));
    assert.ok(controlSites.includes("Cargo.toml"));
    assert.ok(controlSites.includes("Cargo.lock"));

    return { baseline, next, title: pullRequest.title.toString() };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(control, { recursive: true, force: true });
  }
}

test("release-please config and manifest describe the single root package", () => {
  const config = JSON.parse(read(ROOT, CONFIG_FILE));
  const manifest = JSON.parse(read(ROOT, MANIFEST_FILE));
  const identity = readReleaseIdentity(ROOT);
  assert.deepEqual(Object.keys(manifest), ["."]);
  assert.equal(manifest["."], identity.version);
  assert.deepEqual(Object.keys(config.packages), ["."]);
  assert.equal(config.packages["."]["package-name"], "tinybots");
});

test("feature commits since the last release produce a minor release, not a patch", async () => {
  const result = await simulateReleasePullRequest([
    "feat(cloud,node): raise concurrency limits and drop per-bot chat cap (#260) (#278)",
    "feat(web): replace Deck icon with liquid-chrome 4x4 isometric chess board (#255)",
  ]);
  assert.equal(result.next, nextVersion(result.baseline, "minor"));
  if (result.baseline === "0.3.1") assert.equal(result.next, "0.4.0");
});

test("bump-minor-pre-major keeps breaking changes in 0.x minors", async () => {
  const result = await simulateReleasePullRequest([
    "feat(protocol)!: drop the legacy frame envelope",
    "fix(node): keep the updater signature stable",
  ]);
  const [major] = semver(result.baseline);
  if (major === 0) {
    assert.match(result.next, /^0\.\d+\.0$/);
    assert.notEqual(result.next, "1.0.0");
  } else {
    assert.equal(result.next, nextVersion(result.baseline, "minor"));
  }
});

test("fix-only commits produce a patch release", async () => {
  const result = await simulateReleasePullRequest([
    "fix(web): keep the idle composer rectangular",
  ]);
  assert.equal(result.next, nextVersion(result.baseline, "patch"));
});
