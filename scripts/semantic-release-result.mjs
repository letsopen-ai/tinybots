#!/usr/bin/env node
// Record the version and git tag created by semantic-release for GitHub Actions.
//
// Invoked by @semantic-release/exec's successCmd after semantic-release has
// committed, tagged and pushed the release. Appends `version` and `tag` outputs
// to $GITHUB_OUTPUT when set so the calling workflow (auto-release.yml) can
// validate the version/tag, verify the remote tag and write its run summary.
// The tag push itself starts release.yml; nothing here dispatches a workflow.
//
// Usage:
//   node scripts/semantic-release-result.mjs <version> <tag>

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STABLE_SEMVER_RE = /^\d+\.\d+\.\d+$/;

export function recordReleaseResult(version, tag, { outputPath = process.env.GITHUB_OUTPUT } = {}) {
  const cleanVersion = String(version ?? "").trim();
  if (!STABLE_SEMVER_RE.test(cleanVersion)) {
    throw new Error(
      `invalid release version ${JSON.stringify(version)}: expected plain semver X.Y.Z`,
    );
  }

  const cleanTag = String(tag ?? "").trim();
  const expectedTag = `v${cleanVersion}`;
  if (cleanTag !== expectedTag) {
    throw new Error(
      `invalid release tag ${JSON.stringify(tag)}: expected ${expectedTag}`,
    );
  }

  const cleanOutputPath = typeof outputPath === "string" ? outputPath.trim() : "";
  if (cleanOutputPath !== "") {
    fs.mkdirSync(path.dirname(cleanOutputPath), { recursive: true });
    fs.appendFileSync(
      cleanOutputPath,
      `version=${cleanVersion}\ntag=${cleanTag}\n`,
      "utf8",
    );
  }

  return {
    version: cleanVersion,
    tag: cleanTag,
    outputPath: cleanOutputPath || null,
  };
}

function usage() {
  return [
    "Usage: node scripts/semantic-release-result.mjs <version> <tag>",
    "",
    "Validates <version> (X.Y.Z) and <tag> (v<version>) and appends",
    "version=<version> and tag=<tag> to GITHUB_OUTPUT when set.",
  ].join("\n");
}

export function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }

  if (argv.length !== 2) {
    console.error(`Error: expected <version> and <tag> arguments\n\n${usage()}`);
    return 2;
  }

  try {
    const [version, tag] = argv;
    const result = recordReleaseResult(version, tag, {
      outputPath: env.GITHUB_OUTPUT,
    });
    console.log(`semantic-release created version=${result.version} tag=${result.tag}`);
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
