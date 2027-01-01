import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { NODE_RELEASE_PATHS } from "../release-scope.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function readRepoJson(relativePath) {
  return JSON.parse(readRepoFile(relativePath));
}

function extractYamlBlockList(yamlText, key) {
  const lines = yamlText.split(/\r?\n/);
  const keyRe = new RegExp(`^(\\s*)${key}:\\s*$`);
  const startIndex = lines.findIndex((line) => keyRe.test(line));
  assert.ok(startIndex >= 0, `expected YAML key '${key}:'`);
  const baseIndent = keyRe.exec(lines[startIndex])[1].length;
  const items = [];

  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const indent = /^(\s*)/.exec(line)[1].length;
    if (indent <= baseIndent) break;
    const match = /^\s*-\s+(.+?)\s*$/.exec(line);
    assert.ok(match, `unexpected YAML list item under ${key}: ${line}`);
    const raw = match[1].trim();
    const unquoted =
      (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
    items.push(unquoted);
  }

  return items;
}

test("package.json pins exact semantic-release and commitlint devDependencies without forbidden plugins", () => {
  const pkg = readRepoJson("package.json");
  const devDeps = pkg.devDependencies ?? {};

  const expectedPins = {
    "semantic-release": "25.0.9",
    "@semantic-release/commit-analyzer": "13.0.1",
    "@semantic-release/release-notes-generator": "14.1.1",
    "@semantic-release/changelog": "7.0.0",
    "@semantic-release/exec": "7.1.0",
    "@semantic-release/git": "11.0.1",
    "@commitlint/cli": "21.3.0",
    "@commitlint/config-conventional": "21.3.0",
    "@commitlint/lint": "21.3.0",
    "conventional-changelog-conventionalcommits": "10.4.3",
    "conventional-changelog-conventionalcommits-v9":
      "npm:conventional-changelog-conventionalcommits@9.3.1",
  };

  for (const [name, version] of Object.entries(expectedPins)) {
    assert.equal(devDeps[name], version, `expected exact pin ${name}@${version}`);
  }

  const allDeps = { ...(pkg.dependencies ?? {}), ...devDeps };
  assert.equal(allDeps["@semantic-release/npm"], undefined);
  assert.equal(allDeps["@semantic-release/github"], undefined);
  for (const name of Object.keys(allDeps)) {
    assert.equal(/release-please/i.test(name), false, `unexpected release-please dependency: ${name}`);
  }
});

test("no release-please files or mentions remain in release configuration or docs", () => {
  for (const forbidden of [
    "release-please-config.json",
    ".release-please-manifest.json",
    ".github/workflows/release-please.yml",
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, forbidden)), false, `${forbidden} must not exist`);
  }

  for (const file of [
    "package.json",
    ".releaserc.json",
    "commitlint.config.mjs",
    ".github/workflows/commits.yml",
    ".github/workflows/auto-release.yml",
    ".github/workflows/release.yml",
    "docs/release.md",
  ]) {
    const content = readRepoFile(file);
    assert.equal(/release-please/i.test(content), false, `${file} must not mention release-please`);
  }
});

test(".releaserc.json configures main branch, v-tag format, plugin order, assets and [skip ci]", () => {
  const config = readRepoJson(".releaserc.json");

  assert.deepEqual(config.branches, ["main"]);
  assert.equal(config.tagFormat, "v${version}");
  assert.ok(Array.isArray(config.plugins));
  assert.equal(config.plugins.length, 4);

  const pluginNames = config.plugins.map((entry) => (Array.isArray(entry) ? entry[0] : entry));
  assert.deepEqual(pluginNames, [
    "./scripts/semantic-release-node.mjs",
    "@semantic-release/changelog",
    "@semantic-release/exec",
    "@semantic-release/git",
  ]);
  assert.equal(pluginNames.includes("@semantic-release/npm"), false);
  assert.equal(pluginNames.includes("@semantic-release/github"), false);

  assert.equal(config.plugins[0], "./scripts/semantic-release-node.mjs");
  assert.deepEqual(config.plugins[1][1], {
    changelogFile: "CHANGELOG.md",
    changelogTitle: "# Changelog",
  });
  assert.deepEqual(config.plugins[2][1], {
    prepareCmd: "node scripts/prepare-semantic-release.mjs ${nextRelease.version}",
    successCmd: "node scripts/semantic-release-result.mjs ${nextRelease.version} ${nextRelease.gitTag}",
  });
  assert.deepEqual(config.plugins[3][1], {
    assets: [
      "CHANGELOG.md",
      "crates/tinybots-node/tauri.conf.json",
      "crates/*/Cargo.toml",
      "package.json",
      "Cargo.toml",
      "Cargo.lock",
      "crates/tinybots-node/THIRD_PARTY_NOTICES.md",
      "crates/tinybots-node/packaging/windows/THIRD_PARTY_NOTICES.md",
      "crates/tinybots-node/packaging/linux/THIRD_PARTY_NOTICES.md",
      "packages/web/THIRD_PARTY_NOTICES.md",
      "packages/web/public/THIRD_PARTY_NOTICES.md",
      "packages/cloud/THIRD_PARTY_NOTICES.md",
    ],
    message: "chore(release): ${nextRelease.version} [skip ci]\n\n${nextRelease.notes}",
  });
});

test("NODE_RELEASE_PATHS is frozen, matches auto-release.yml paths exactly, and excludes non-node packages", () => {
  assert.equal(Object.isFrozen(NODE_RELEASE_PATHS), true);

  const workflow = readRepoFile(".github/workflows/auto-release.yml");
  const workflowPaths = extractYamlBlockList(workflow, "paths");
  assert.deepEqual(workflowPaths, [...NODE_RELEASE_PATHS]);

  // Required inclusions.
  for (const required of [
    "crates/tinybots-node/**",
    "crates/tinybots-protocol/**",
    "Cargo.toml",
    "Cargo.lock",
    ".cargo/**",
    "package.json",
    "pnpm-workspace.yaml",
    "scripts/prepare-semantic-release.mjs",
    "scripts/semantic-release-node.mjs",
    "scripts/semantic-release-result.mjs",
    "scripts/release-scope.mjs",
    ".releaserc.json",
    ".github/workflows/auto-release.yml",
    ".github/workflows/release.yml",
  ]) {
    assert.ok(NODE_RELEASE_PATHS.includes(required), `expected ${required} in NODE_RELEASE_PATHS`);
  }

  // Required exclusions.
  assert.equal(
    NODE_RELEASE_PATHS.includes("pnpm-lock.yaml"),
    false,
    "pnpm-lock.yaml is a shared workspace lockfile and must not trigger desktop releases",
  );
  for (const entry of NODE_RELEASE_PATHS) {
    assert.equal(entry.startsWith("packages/web"), false, `unexpected web path: ${entry}`);
    assert.equal(entry.startsWith("packages/cloud"), false, `unexpected cloud path: ${entry}`);
    assert.equal(entry.startsWith("packages/protocol"), false, `unexpected protocol package path: ${entry}`);
    assert.equal(entry.startsWith("packages/desktop-ui"), false, `unexpected desktop-ui path: ${entry}`);
    assert.equal(entry.startsWith("docs/"), false, `unexpected docs path: ${entry}`);
  }
});

test("commits.yml lints pull request titles as the simulated squash subject with GitHub's (#N) suffix", () => {
  const workflow = readRepoFile(".github/workflows/commits.yml");

  assert.match(workflow, /Check the pull request title as the squash subject/);
  assert.match(workflow, /PR_NUMBER:\s*\$\{\{\s*github\.event\.pull_request\.number\s*\}\}/);
  assert.match(workflow, /printf '%s \(#%s\)\\n' "\$PR_TITLE" "\$PR_NUMBER" \| pnpm exec commitlint --verbose/);
});

test("auto-release.yml uses GITHUB_TOKEN (no PAT), serial concurrency, write permissions and explicit dispatch", () => {
  const workflow = readRepoFile(".github/workflows/auto-release.yml");

  assert.match(workflow, /^name:\s*Auto release$/m);
  assert.match(workflow, /group:\s*auto-release-main/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
  assert.match(workflow, /contents:\s*write/);
  assert.match(workflow, /actions:\s*write/);
  assert.match(workflow, /fetch-depth:\s*0/);
  assert.match(workflow, /node-version:\s*22/);
  assert.match(workflow, /pnpm install --frozen-lockfile/);
  assert.match(workflow, /GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.match(workflow, /run:\s*pnpm exec semantic-release/);
  assert.match(workflow, /if:\s*steps\.release\.outputs\.tag != ''/);
  assert.match(workflow, /git ls-remote --tags origin "refs\/tags\/\$TAG"/);
  assert.match(workflow, /gh workflow run release\.yml/);
  assert.match(workflow, /--repo "\$GITHUB_REPOSITORY"/);
  assert.match(workflow, /--ref "\$TAG"/);
  assert.match(workflow, /-f tag="\$TAG"/);
  assert.match(workflow, /-f publish=true/);
  assert.equal(/secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]+/.test(workflow), false, "auto-release.yml must not use a PAT");
});

test("release.yml declares dispatch inputs, checks out exact ref in every job, and gates publish via mode output", () => {
  const workflow = readRepoFile(".github/workflows/release.yml");

  // Triggers and workflow_dispatch inputs.
  assert.match(workflow, /push:\s*\n\s+tags:\s*\n\s+-\s*"v\*"/);
  assert.match(workflow, /workflow_dispatch:\s*\n\s+inputs:/);
  assert.match(workflow, /\btag:\s*\n[\s\S]*?required:\s*false[\s\S]*?type:\s*string/);
  assert.match(workflow, /\bpublish:\s*\n[\s\S]*?required:\s*false[\s\S]*?type:\s*boolean[\s\S]*?default:\s*false/);

  // Every checkout step across all 5 jobs checks out inputs.tag || github.ref.
  const checkoutMatches = workflow.match(/uses:\s*actions\/checkout@v4/g) ?? [];
  const checkoutWithRefMatches =
    workflow.match(/uses:\s*actions\/checkout@v4\n\s+with:\n\s+ref:\s*\$\{\{\s*inputs\.tag \|\| github\.ref\s*\}\}/g) ??
    [];
  assert.equal(checkoutMatches.length, 5, "expected 5 checkout steps in release.yml");
  assert.equal(
    checkoutWithRefMatches.length,
    checkoutMatches.length,
    "every checkout step in release.yml must set ref: ${{ inputs.tag || github.ref }}",
  );

  // Gate checks tag unconditionally and rejects publish=true without tag.
  assert.match(workflow, /node scripts\/sync-version\.mjs --check-tag "\$tag"/);
  assert.match(workflow, /workflow_dispatch with publish=true requires an exact tag input/);

  // Assemble publish/dry-run gating uses steps.mode.outputs.publish, not github.event_name.
  assert.match(workflow, /id:\s*mode/);
  const publishConditionMatches = workflow.match(/if:\s*steps\.mode\.outputs\.publish == 'true'/g) ?? [];
  const dryRunConditionMatches = workflow.match(/if:\s*steps\.mode\.outputs\.publish != 'true'/g) ?? [];
  assert.equal(publishConditionMatches.length, 5, "expected 5 publish-gated steps in assemble");
  assert.equal(dryRunConditionMatches.length, 2, "expected 2 dry-run-gated steps in assemble");
  assert.equal(/if:\s*github\.event_name == 'push'/.test(workflow), false);
  assert.equal(/if:\s*github\.event_name == 'workflow_dispatch'/.test(workflow), false);
});
