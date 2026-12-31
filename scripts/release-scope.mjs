// Authoritative desktop node release path scope and git commit filtering.
//
// Only commits that touch at least one path in NODE_RELEASE_PATHS trigger a
// desktop release or appear in desktop release notes / CHANGELOG.md. Web,
// cloud, protocol TypeScript packages, desktop-ui tests, and docs are excluded.
//
// Keep `.github/workflows/auto-release.yml`'s `on.push.paths` list identical
// to NODE_RELEASE_PATHS in the same order; tests enforce exact equality.

import { spawnSync } from "node:child_process";

export const NODE_RELEASE_PATHS = Object.freeze([
  "crates/tinybots-node/**",
  "crates/tinybots-protocol/**",
  "Cargo.toml",
  "Cargo.lock",
  ".cargo/**",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "scripts/package-macos.mjs",
  "scripts/package-windows.mjs",
  "scripts/package-linux.mjs",
  "scripts/package-linux-appimage.mjs",
  "scripts/cua-driver-release.mjs",
  "scripts/updater-signing.mjs",
  "scripts/release-assets.mjs",
  "scripts/sync-version.mjs",
  "scripts/notices.mjs",
  "scripts/generate-tray-icons.mjs",
  "scripts/prepare-semantic-release.mjs",
  "scripts/semantic-release-node.mjs",
  "scripts/semantic-release-result.mjs",
  "scripts/release-scope.mjs",
  ".releaserc.json",
  ".github/workflows/auto-release.yml",
  ".github/workflows/release.yml",
]);

export function normalizeRepoPath(filePath) {
  return String(filePath ?? "")
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/|\/)+/, "");
}

export function matchesReleasePath(filePath, pattern) {
  const normalizedPath = normalizeRepoPath(filePath);
  const normalizedPattern = normalizeRepoPath(pattern);
  if (normalizedPath === "" || normalizedPattern === "") {
    return false;
  }
  if (normalizedPattern.endsWith("/**")) {
    const prefix = normalizedPattern.slice(0, -3);
    if (prefix === "") return true;
    return normalizedPath.startsWith(`${prefix}/`);
  }
  return normalizedPath === normalizedPattern;
}

export function isNodeReleasePath(filePath, patterns = NODE_RELEASE_PATHS) {
  const normalizedPath = normalizeRepoPath(filePath);
  if (normalizedPath === "") return false;
  return patterns.some((pattern) => matchesReleasePath(normalizedPath, pattern));
}

// List repository-relative files changed by a commit. Root commits are
// diffed against the empty tree; a merge is diffed against its first parent
// only, so a change merged in from another branch is not counted twice.
export function listCommitFiles(cwd, hash) {
  const cleanHash = String(hash ?? "").trim();
  if (cleanHash === "") {
    throw new Error("listCommitFiles requires a non-empty commit hash");
  }

  const git = (args) => {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      shell: false,
    });
    if (result.error) {
      throw new Error(
        `failed to run git for ${cleanHash}: ${result.error.message}`,
      );
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr ?? "").trim();
      throw new Error(
        `git ${args[0]} failed for ${cleanHash} (exit ${result.status})${
          stderr ? `: ${stderr}` : ""
        }`,
      );
    }
    return String(result.stdout ?? "");
  };

  const parentsLine = git(["rev-list", "--parents", "-n", "1", cleanHash]).trim();
  const [, ...parents] = parentsLine.split(" ");
  const args = ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z"];
  if (parents.length === 0) {
    args.push("--root", cleanHash);
  } else {
    args.push(parents[0], cleanHash);
  }

  const files = git(args)
    .split("\0")
    .map((entry) => normalizeRepoPath(entry))
    .filter(Boolean);

  return [...new Set(files)];
}

export function commitTouchesNode(
  commitOrHash,
  { cwd = process.cwd(), patterns = NODE_RELEASE_PATHS, listFiles = listCommitFiles } = {},
) {
  const hash =
    typeof commitOrHash === "string"
      ? commitOrHash
      : (commitOrHash?.hash ?? commitOrHash?.commit?.long);
  if (typeof hash !== "string" || hash.trim() === "") {
    throw new Error("commitTouchesNode requires a commit hash or commit object with hash");
  }
  const files = listFiles(cwd, hash.trim());
  return files.some((file) => isNodeReleasePath(file, patterns));
}

export function filterNodeCommits(
  commits,
  { cwd = process.cwd(), patterns = NODE_RELEASE_PATHS, listFiles = listCommitFiles } = {},
) {
  if (!Array.isArray(commits) || commits.length === 0) {
    return [];
  }
  return commits.filter((commit) =>
    commitTouchesNode(commit, { cwd, patterns, listFiles }),
  );
}
