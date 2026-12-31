// Local semantic-release plugin for the tinybots desktop node.
//
// semantic-release clones context per plugin, so filtering commits in a
// separate step would not persist to downstream plugins. This plugin wraps the
// official @semantic-release/commit-analyzer and
// @semantic-release/release-notes-generator plugins directly, filtering
// context.commits to commits touching NODE_RELEASE_PATHS before delegating.
//
// The preset is loaded through the `conventional-changelog-conventionalcommits-v9`
// alias. commitlint's config-conventional requires preset 10, while
// semantic-release 25's release-notes-generator ships with Conventional
// Changelog Writer 8, whose compatible preset is 9.3.1. Both are pinned exact;
// the alias keeps the commitlint config and release notes on compatible
// versions without downgrading either.
//
// While the current release version is 0.x (< 1.0.0), breaking changes are
// capped from a major bump to a minor bump so 0.x stays pre-1.0 until 1.0.0
// is explicitly adopted.

import { analyzeCommits as analyzeOfficialCommits } from "@semantic-release/commit-analyzer";
import { generateNotes as generateOfficialNotes } from "@semantic-release/release-notes-generator";

import { filterNodeCommits } from "./release-scope.mjs";
import { readReleaseIdentity } from "./sync-version.mjs";

const DEFAULT_PRESET_CONFIG = "conventional-changelog-conventionalcommits-v9";

function withDefaultPreset(pluginConfig = {}) {
  if (pluginConfig && (pluginConfig.preset || pluginConfig.config)) {
    return pluginConfig;
  }
  return {
    ...pluginConfig,
    config: DEFAULT_PRESET_CONFIG,
  };
}

function isZeroMajorVersion(version) {
  const match = /^(\d+)\.\d+\.\d+/.exec(String(version ?? "").trim());
  return match !== null && Number(match[1]) === 0;
}

export async function analyzeCommits(pluginConfig = {}, context) {
  const commits = Array.isArray(context.commits) ? context.commits : [];
  const cwd = context.cwd ?? process.cwd();
  const logger = context.logger ?? console;

  const nodeCommits = filterNodeCommits(commits, { cwd });
  logger.log(
    "Matched %d of %d commit(s) touching desktop node release paths.",
    nodeCommits.length,
    commits.length,
  );

  if (nodeCommits.length === 0) {
    logger.log("No commits touch desktop node release paths; skipping release.");
    return null;
  }

  const effectiveConfig = withDefaultPreset(pluginConfig);
  const releaseType = await analyzeOfficialCommits(effectiveConfig, {
    ...context,
    commits: nodeCommits,
  });

  if (!releaseType) {
    return null;
  }

  if (releaseType === "major") {
    const currentVersion = readReleaseIdentity(cwd).version;
    if (isZeroMajorVersion(currentVersion)) {
      logger.log(
        "Capping breaking-change release from major to minor while current version is %s (< 1.0.0).",
        currentVersion,
      );
      return "minor";
    }
  }

  return releaseType;
}

export async function generateNotes(pluginConfig = {}, context) {
  const commits = Array.isArray(context.commits) ? context.commits : [];
  const cwd = context.cwd ?? process.cwd();
  const logger = context.logger ?? console;

  const nodeCommits = filterNodeCommits(commits, { cwd });
  logger.log(
    "Generating release notes from %d of %d commit(s) touching desktop node release paths.",
    nodeCommits.length,
    commits.length,
  );

  const effectiveConfig = withDefaultPreset(pluginConfig);
  return generateOfficialNotes(effectiveConfig, {
    ...context,
    commits: nodeCommits,
  });
}
