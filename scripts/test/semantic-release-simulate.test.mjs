import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import lint from "@commitlint/lint";
import conventionalCommits from "conventional-changelog-conventionalcommits";

import commitlintConfig from "../../commitlint.config.mjs";
import { prepareRelease } from "../prepare-semantic-release.mjs";
import { checkVersions, readReleaseIdentity } from "../sync-version.mjs";
import { populateReleaseFixture } from "./release-fixture.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SEMANTIC_RELEASE_BIN = path.join(
  REPO_ROOT,
  "node_modules",
  "semantic-release",
  "bin",
  "semantic-release.js",
);
const REMOTE_URL = "https://github.com/letsopen-ai/tinybots.git";
const BASELINE_VERSION = "0.3.1";
const BASELINE_TAG = `v${BASELINE_VERSION}`;
// A valid lockfile change for a simulated web-only dependency commit; notice
// regeneration parses pnpm-lock.yaml during release preparation.
const PNPM_LOCK_WITH_WEB_CHANGE = `${fs.readFileSync(path.join(REPO_ROOT, "pnpm-lock.yaml"), "utf8")}# simulated web dependency change\n`;

const { parser: commitlintParserOpts } = await conventionalCommits();

function writeFile(root, relativePath, content) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  return target;
}

function buildCleanEnv(githubOutputPath, emptyGitConfigPath) {
  const env = {};
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "SystemRoot",
    "USERPROFILE",
    "COMSPEC",
  ]) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  const nodeBinDir = path.dirname(process.execPath);
  env.PATH = env.PATH ? `${nodeBinDir}${path.delimiter}${env.PATH}` : nodeBinDir;
  env.GITHUB_OUTPUT = githubOutputPath;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = emptyGitConfigPath;
  env.GIT_AUTHOR_NAME = "github-actions[bot]";
  env.GIT_AUTHOR_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";
  env.GIT_COMMITTER_NAME = "github-actions[bot]";
  env.GIT_COMMITTER_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";
  return env;
}

function runGitRaw(cwd, args, env) {
  const result = spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    shell: false,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.status}):\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    );
  }
  return result.stdout;
}

function runGit(cwd, args, env) {
  return runGitRaw(cwd, args, env).trim();
}

// Read the exact commit message stored in the commit object. `git log --format=%B`
// appends its own trailing newline, so parsing `git cat-file commit` keeps the
// stored message (Git's single trailing newline included) unambiguous.
function readCommitMessage(cwd, gitDir, rev, env) {
  const object = runGitRaw(cwd, ["--git-dir", gitDir, "cat-file", "commit", rev], env);
  const separator = object.indexOf("\n\n");
  if (separator === -1) {
    throw new Error(`commit ${rev} has no header/body separator`);
  }
  return object.slice(separator + 2);
}

function parseGithubOutput(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return {};
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx === -1) continue;
    out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

async function runSimulation(commitsToApply) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-sr-sim-"));
  const bareDir = path.join(tmpRoot, "origin.git");
  const workDir = path.join(tmpRoot, "repo");
  const githubOutputPath = path.join(tmpRoot, "github-output.txt");
  const emptyGitConfigPath = path.join(tmpRoot, "empty.gitconfig");

  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(emptyGitConfigPath, "", "utf8");

  const env = buildCleanEnv(githubOutputPath, emptyGitConfigPath);

  try {
    // Initialize local bare remote with main as HEAD (no network).
    runGit(bareDir, ["init", "--bare"], env);
    runGit(bareDir, ["symbolic-ref", "HEAD", "refs/heads/main"], env);

    // Copy real release inputs (including the notice inputs and scripts) and
    // normalize baseline version to 0.3.1 so tests remain stable even after
    // future releases advance the real repo version. node_modules is linked
    // from the real workspace for notice generation and plugin/preset imports.
    populateReleaseFixture(workDir);
    prepareRelease(BASELINE_VERSION, workDir);
    writeFile(workDir, ".gitignore", "node_modules/\n");

    // Initialize working repo pointing at https://github.com/letsopen-ai/tinybots.git
    // rewritten via local git config to the temporary bare repo (zero network).
    runGit(workDir, ["init", "-b", "main"], env);
    runGit(workDir, ["config", "user.name", "github-actions[bot]"], env);
    runGit(
      workDir,
      ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"],
      env,
    );
    runGit(workDir, ["config", "commit.gpgsign", "false"], env);
    runGit(workDir, ["config", "tag.gpgsign", "false"], env);
    runGit(workDir, ["remote", "add", "origin", REMOTE_URL], env);
    runGit(
      workDir,
      ["config", `url.${pathToFileURL(bareDir).href}.insteadOf`, REMOTE_URL],
      env,
    );

    // Baseline release commit + v0.3.1 tag pushed to bare remote.
    runGit(workDir, ["add", "."], env);
    runGit(workDir, ["commit", "-m", `chore(release): ${BASELINE_VERSION}`], env);
    runGit(workDir, ["tag", BASELINE_TAG], env);
    runGit(workDir, ["push", "origin", "main", "--tags"], env);

    // Apply scenario commits and push them to origin/main.
    for (const entry of commitsToApply) {
      for (const [filePath, content] of Object.entries(entry.files)) {
        writeFile(workDir, filePath, content);
      }
      runGit(workDir, ["add", ...Object.keys(entry.files)], env);
      runGit(workDir, ["commit", "-m", entry.message], env);
    }
    if (commitsToApply.length > 0) {
      runGit(workDir, ["push", "origin", "main"], env);
    }

    // Execute real semantic-release CLI with --no-ci against local bare remote.
    const cli = spawnSync(process.execPath, [SEMANTIC_RELEASE_BIN, "--no-ci"], {
      cwd: workDir,
      env,
      encoding: "utf8",
      shell: false,
    });
    if (cli.error) throw cli.error;
    assert.equal(
      cli.status,
      0,
      `semantic-release exited ${cli.status}\nstdout:\n${cli.stdout}\nstderr:\n${cli.stderr}`,
    );

    const bareTags = runGit(tmpRoot, ["--git-dir", bareDir, "tag", "--list"], env)
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    const bareHeadSha = runGit(tmpRoot, ["--git-dir", bareDir, "rev-parse", "refs/heads/main"], env);
    const bareHeadMessage = readCommitMessage(
      tmpRoot,
      bareDir,
      "refs/heads/main",
      env,
    );
    const tagCommits = {};
    for (const tag of bareTags) {
      tagCommits[tag] = runGit(
        tmpRoot,
        ["--git-dir", bareDir, "rev-list", "-n", "1", `refs/tags/${tag}`],
        env,
      );
    }

    const outputs = parseGithubOutput(githubOutputPath);
    const changelogPath = path.join(workDir, "CHANGELOG.md");
    const changelog = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, "utf8") : null;
    const versionReport = checkVersions(workDir);
    const identity = readReleaseIdentity(workDir);
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(workDir, "package.json"), "utf8")).version;
    const cargoToml = fs.readFileSync(path.join(workDir, "Cargo.toml"), "utf8");
    const cargoLock = fs.readFileSync(path.join(workDir, "Cargo.lock"), "utf8");
    const headFiles = runGit(workDir, ["show", "--pretty=format:", "--name-only", "HEAD"], env)
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    const noticesCheck = spawnSync(process.execPath, ["scripts/notices.mjs", "--check"], {
      cwd: workDir,
      env,
      encoding: "utf8",
      shell: false,
    });

    return {
      stdout: cli.stdout,
      stderr: cli.stderr,
      bareTags,
      bareHeadSha,
      bareHeadMessage,
      tagCommits,
      outputs,
      changelog,
      versionReport,
      identity,
      pkgVersion,
      cargoToml,
      cargoLock,
      headFiles,
      noticesCheck,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function assertReleaseCommitLintable(message) {
  const lintResult = await lint(message, commitlintConfig.rules, {
    parserOpts: commitlintParserOpts,
  });
  assert.equal(
    lintResult.valid,
    true,
    `release commit failed commitlint:\n${message}\n${JSON.stringify(lintResult.errors)}`,
  );
}

// The release commit message must be exactly one header line plus Git's
// trailing newline: no blank line, no body, and no release notes.
function assertHeaderOnlyReleaseCommitMessage(message, version) {
  assert.equal(
    message,
    `chore(release): ${version}\n`,
    `expected header-only release commit message with only Git's trailing newline, got ${JSON.stringify(message)}`,
  );
}

const DESKTOP_NOTICE_FILES = [
  "crates/tinybots-node/THIRD_PARTY_NOTICES.md",
  "crates/tinybots-node/packaging/windows/THIRD_PARTY_NOTICES.md",
  "crates/tinybots-node/packaging/linux/THIRD_PARTY_NOTICES.md",
];
const UNCHANGED_NOTICE_FILES = [
  "packages/web/THIRD_PARTY_NOTICES.md",
  "packages/web/public/THIRD_PARTY_NOTICES.md",
  "packages/cloud/THIRD_PARTY_NOTICES.md",
];

// The release commit must carry the regenerated desktop notices (their
// Cargo.lock hash changed with the version bump), must not touch notices whose
// content did not change, and must pass the same notices check as the Gate.
function assertReleaseNoticesCommitted(result) {
  for (const file of DESKTOP_NOTICE_FILES) {
    assert.ok(result.headFiles.includes(file), `release commit is missing ${file}: ${result.headFiles}`);
  }
  for (const file of UNCHANGED_NOTICE_FILES) {
    assert.equal(result.headFiles.includes(file), false, `release commit should not touch ${file}`);
  }
  assert.equal(
    result.noticesCheck.status,
    0,
    `notices:check failed after release:
stdout:
${result.noticesCheck.stdout}
stderr:
${result.noticesCheck.stderr}`,
  );
}

test("semantic-release simulation: node feat bumps 0.3.1 -> 0.4.0 and syncs all version copies", async () => {
  const result = await runSimulation([
    {
      message: "feat(node): add tray status indicator",
      files: {
        "crates/tinybots-node/src/tray_indicator.txt": "indicator\n",
      },
    },
  ]);

  assert.deepEqual(result.bareTags, ["v0.3.1", "v0.4.0"]);
  assert.equal(result.tagCommits["v0.4.0"], result.bareHeadSha);
  assert.deepEqual(result.outputs, { version: "0.4.0", tag: "v0.4.0" });
  assert.equal(result.identity.version, "0.4.0");
  assert.equal(result.pkgVersion, "0.4.0");
  assert.equal(result.versionReport.mismatches.length, 0);
  assert.match(result.cargoToml, /\[workspace\.package\]\nversion = "0\.4\.0"/);
  assert.match(result.cargoLock, /name = "tinybots-node"\nversion = "0\.4\.0"/);
  assert.match(result.cargoLock, /name = "tinybots-protocol"\nversion = "0\.4\.0"/);
  assert.ok(result.changelog !== null);
  assert.match(result.changelog, /^# Changelog/);
  assert.match(result.changelog, /add tray status indicator/);
  assertHeaderOnlyReleaseCommitMessage(result.bareHeadMessage, "0.4.0");
  assert.equal(result.bareHeadMessage.includes("add tray status indicator"), false);
  assertReleaseNoticesCommitted(result);
  await assertReleaseCommitLintable(result.bareHeadMessage);
});

test("semantic-release simulation: node fix bumps 0.3.1 -> 0.3.2", async () => {
  const result = await runSimulation([
    {
      message: "fix(protocol): handle empty status frame",
      files: {
        "crates/tinybots-protocol/src/fix.txt": "fixed\n",
      },
    },
  ]);

  assert.deepEqual(result.bareTags, ["v0.3.1", "v0.3.2"]);
  assert.equal(result.tagCommits["v0.3.2"], result.bareHeadSha);
  assert.deepEqual(result.outputs, { version: "0.3.2", tag: "v0.3.2" });
  assert.equal(result.identity.version, "0.3.2");
  assert.equal(result.pkgVersion, "0.3.2");
  assert.equal(result.versionReport.mismatches.length, 0);
  assert.ok(result.changelog !== null);
  assert.match(result.changelog, /handle empty status frame/);
  assertHeaderOnlyReleaseCommitMessage(result.bareHeadMessage, "0.3.2");
  assert.equal(result.bareHeadMessage.includes("handle empty status frame"), false);
  assertReleaseNoticesCommitted(result);
  await assertReleaseCommitLintable(result.bareHeadMessage);
});

test("semantic-release simulation: breaking node commit on 0.3.1 caps to 0.4.0 instead of 1.0.0", async () => {
  const result = await runSimulation([
    {
      message:
        "feat(node)!: replace legacy pairing handshake\n\nBREAKING CHANGE: legacy pairing handshake frames are removed.",
      files: {
        "crates/tinybots-node/src/breaking.txt": "v2 handshake\n",
      },
    },
  ]);

  assert.deepEqual(result.bareTags, ["v0.3.1", "v0.4.0"]);
  assert.equal(result.bareTags.includes("v1.0.0"), false);
  assert.equal(result.tagCommits["v0.4.0"], result.bareHeadSha);
  assert.deepEqual(result.outputs, { version: "0.4.0", tag: "v0.4.0" });
  assert.equal(result.identity.version, "0.4.0");
  assert.equal(result.versionReport.mismatches.length, 0);
  assert.ok(result.changelog !== null);
  assert.match(result.changelog, /replace legacy pairing handshake/);
  assert.match(result.changelog, /legacy pairing handshake frames are removed/);
  assertHeaderOnlyReleaseCommitMessage(result.bareHeadMessage, "0.4.0");
  assert.equal(result.bareHeadMessage.includes("replace legacy pairing handshake"), false);
  assert.equal(result.bareHeadMessage.includes("legacy pairing handshake frames are removed"), false);
  assertReleaseNoticesCommitted(result);
  await assertReleaseCommitLintable(result.bareHeadMessage);
});

test("semantic-release simulation: non-node-only commits produce no release, no tag and empty output", async () => {
  const result = await runSimulation([
    {
      message: "feat(web): add keyboard shortcut modal",
      files: {
        "packages/web/src/modal.ts": "export const modal = true;\n",
      },
    },
    {
      message: "fix(cloud): retry webhook delivery",
      files: {
        "packages/cloud/src/retry.ts": "export const retry = 3;\n",
      },
    },
    {
      message: "feat(web)!: drop old theme token\n\nBREAKING CHANGE: old theme token removed.",
      files: {
        "packages/web/src/theme.ts": "export const theme = 'v2';\n",
      },
    },
    {
      message: "docs: update self-hosting notes",
      files: {
        "docs/note.md": "notes\n",
      },
    },
  ]);

  assert.deepEqual(result.bareTags, ["v0.3.1"]);
  assert.deepEqual(result.outputs, {});
  assert.equal(result.identity.version, "0.3.1");
  assert.equal(result.pkgVersion, "0.3.1");
  assert.equal(result.changelog, null);
});

test("semantic-release simulation: mixed node feat + non-node feat/breaking releases 0.4.0 with node-only notes", async () => {
  const result = await runSimulation([
    {
      message: "feat(node): support custom download directory",
      files: {
        "crates/tinybots-node/src/downloads.txt": "custom dir\n",
      },
    },
    {
      message: "feat(web): add dark mode switcher",
      files: {
        "packages/web/src/dark-mode.ts": "export const dark = true;\n",
      },
    },
    {
      message:
        "feat(web)!: drop legacy mobile route\n\nBREAKING CHANGE: legacy mobile route removed.",
      files: {
        "packages/web/src/routes.ts": "export const routes = [];\n",
      },
    },
  ]);

  assert.deepEqual(result.bareTags, ["v0.3.1", "v0.4.0"]);
  assert.equal(result.bareTags.includes("v1.0.0"), false);
  assert.equal(result.tagCommits["v0.4.0"], result.bareHeadSha);
  assert.deepEqual(result.outputs, { version: "0.4.0", tag: "v0.4.0" });
  assert.equal(result.identity.version, "0.4.0");
  assert.equal(result.versionReport.mismatches.length, 0);

  assert.ok(result.changelog !== null);
  assert.match(result.changelog, /support custom download directory/);
  assert.equal(result.changelog.includes("add dark mode switcher"), false);
  assert.equal(result.changelog.includes("drop legacy mobile route"), false);
  assert.equal(result.changelog.includes("legacy mobile route removed"), false);

  assertHeaderOnlyReleaseCommitMessage(result.bareHeadMessage, "0.4.0");
  assert.equal(result.bareHeadMessage.includes("support custom download directory"), false);
  assert.equal(result.bareHeadMessage.includes("add dark mode switcher"), false);
  assert.equal(result.bareHeadMessage.includes("drop legacy mobile route"), false);
  assertReleaseNoticesCommitted(result);
  await assertReleaseCommitLintable(result.bareHeadMessage);
});

test("semantic-release simulation: web-only feat with package.json and pnpm-lock change produces no release", async () => {
  const result = await runSimulation([
    {
      message: "feat(web): update browser dependency",
      files: {
        "packages/web/package.json": '{"name":"@tinybots/web","dependencies":{"left-pad":"1.3.0"}}\n',
        "pnpm-lock.yaml": PNPM_LOCK_WITH_WEB_CHANGE,
      },
    },
  ]);

  assert.deepEqual(result.bareTags, ["v0.3.1"]);
  assert.deepEqual(result.outputs, {});
  assert.equal(result.identity.version, "0.3.1");
  assert.equal(result.pkgVersion, "0.3.1");
  assert.equal(result.changelog, null);
});

test("semantic-release simulation: mixed node feat + web feat with pnpm-lock change releases from node commit only", async () => {
  const result = await runSimulation([
    {
      message: "feat(node): support custom download directory",
      files: {
        "crates/tinybots-node/src/downloads.txt": "custom dir\n",
      },
    },
    {
      message: "feat(web): add dark mode switcher",
      files: {
        "packages/web/package.json": '{"name":"@tinybots/web","dependencies":{"left-pad":"1.3.0"}}\n',
        "pnpm-lock.yaml": PNPM_LOCK_WITH_WEB_CHANGE,
      },
    },
  ]);

  assert.deepEqual(result.bareTags, ["v0.3.1", "v0.4.0"]);
  assert.equal(result.tagCommits["v0.4.0"], result.bareHeadSha);
  assert.deepEqual(result.outputs, { version: "0.4.0", tag: "v0.4.0" });
  assert.equal(result.identity.version, "0.4.0");
  assert.equal(result.versionReport.mismatches.length, 0);

  assert.ok(result.changelog !== null);
  assert.match(result.changelog, /support custom download directory/);
  assert.equal(result.changelog.includes("add dark mode switcher"), false);
  assert.equal(result.changelog.includes("update browser dependency"), false);

  assertHeaderOnlyReleaseCommitMessage(result.bareHeadMessage, "0.4.0");
  assert.equal(result.bareHeadMessage.includes("support custom download directory"), false);
  assert.equal(result.bareHeadMessage.includes("add dark mode switcher"), false);
  assertReleaseNoticesCommitted(result);
  await assertReleaseCommitLintable(result.bareHeadMessage);
});

test("semantic-release simulation: standard Git revert with trailer bumps patch, bare revert header does not", async () => {
  const bareRevert = await runSimulation([
    {
      message: "revert: feat(node): add tray status indicator",
      files: {
        "crates/tinybots-node/src/tray_indicator.txt": "reverted\n",
      },
    },
  ]);
  assert.deepEqual(bareRevert.bareTags, ["v0.3.1"]);
  assert.deepEqual(bareRevert.outputs, {});
  assert.equal(bareRevert.changelog, null);

  const trackedRevert = await runSimulation([
    {
      message:
        "revert: feat(node): add tray status indicator\n\nThis reverts commit 0123456789abcdef0123456789abcdef01234567.",
      files: {
        "crates/tinybots-node/src/tray_indicator.txt": "reverted\n",
      },
    },
  ]);
  assert.deepEqual(trackedRevert.bareTags, ["v0.3.1", "v0.3.2"]);
  assert.deepEqual(trackedRevert.outputs, { version: "0.3.2", tag: "v0.3.2" });
  assert.equal(trackedRevert.identity.version, "0.3.2");
  assert.ok(trackedRevert.changelog !== null);
  assert.match(trackedRevert.changelog, /add tray status indicator/);
  assertHeaderOnlyReleaseCommitMessage(trackedRevert.bareHeadMessage, "0.3.2");
  assert.equal(trackedRevert.bareHeadMessage.includes("add tray status indicator"), false);
  assertReleaseNoticesCommitted(trackedRevert);
  await assertReleaseCommitLintable(trackedRevert.bareHeadMessage);
});

test("semantic-release simulation: skip tokens in source release notes never leak into the header-only release commit", async () => {
  const skipTokens = [
    "[skip ci]",
    "[ci skip]",
    "[no ci]",
    "[skip actions]",
    "[actions skip]",
    "skip-checks: true",
  ];
  const tokenBearingCommit = {
    message:
      "fix(node): guard stale reconnect timer [skip ci]\n\n" +
      "Also mentions [ci skip], [no ci], [skip actions], [actions skip] and skip-checks: true in the source details.",
    files: {
      "crates/tinybots-node/src/reconnect_guard.txt": "guarded\n",
    },
  };
  const cleanTriggerCommit = {
    message: "fix(node): keep retry counter after reconnect",
    files: {
      "crates/tinybots-node/src/retry_counter.txt": "preserved\n",
    },
  };
  await assertReleaseCommitLintable(tokenBearingCommit.message);
  await assertReleaseCommitLintable(cleanTriggerCommit.message);

  const result = await runSimulation([tokenBearingCommit, cleanTriggerCommit]);

  assert.deepEqual(result.bareTags, ["v0.3.1", "v0.3.2"]);
  assert.equal(result.tagCommits["v0.3.2"], result.bareHeadSha);
  assert.deepEqual(result.outputs, { version: "0.3.2", tag: "v0.3.2" });
  assert.equal(result.identity.version, "0.3.2");
  assert.equal(result.versionReport.mismatches.length, 0);

  assert.ok(result.changelog !== null);
  assert.match(result.changelog, /\[skip ci\]/i);
  assert.match(result.changelog, /guard stale reconnect timer/);
  assert.match(result.changelog, /keep retry counter after reconnect/);

  assertHeaderOnlyReleaseCommitMessage(result.bareHeadMessage, "0.3.2");
  assert.equal(result.bareHeadMessage.includes("guard stale reconnect timer"), false);
  assert.equal(result.bareHeadMessage.includes("keep retry counter after reconnect"), false);
  for (const token of skipTokens) {
    assert.equal(
      result.bareHeadMessage.toLowerCase().includes(token.toLowerCase()),
      false,
      `release commit message must not contain skip token text: ${token}`,
    );
  }
  assertReleaseNoticesCommitted(result);
  await assertReleaseCommitLintable(result.bareHeadMessage);
});
