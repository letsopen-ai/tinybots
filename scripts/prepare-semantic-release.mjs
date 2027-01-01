#!/usr/bin/env node
// Prepare version files for a semantic-release desktop release.
//
// Updates crates/*/tauri.conf.json (the single source of truth), runs
// syncVersions() so package.json, Cargo.toml, any explicit crate manifests and
// local Cargo.lock entries match, verifies checkVersions() reports zero
// mismatches, then regenerates the third-party notices because the desktop
// notices embed the Cargo.lock hash. Only notice files whose content changed
// are written and returned.
//
// Usage:
//   node scripts/prepare-semantic-release.mjs <version> [--root <dir>]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkNotices, refreshNotices } from "./notices.mjs";
import {
  REPO_ROOT,
  checkVersions,
  expectedTag,
  findTauriConfig,
  formatMismatches,
  readReleaseIdentity,
  syncVersions,
} from "./sync-version.mjs";

const STABLE_SEMVER_RE = /^\d+\.\d+\.\d+$/;

function relative(root, file) {
  return path.relative(root, file) || ".";
}

export function validateReleaseVersion(version) {
  const clean = String(version ?? "").trim();
  if (!STABLE_SEMVER_RE.test(clean)) {
    throw new Error(
      `invalid release version ${JSON.stringify(version)}: expected plain semver X.Y.Z (for example 0.4.0)`,
    );
  }
  return clean;
}

export function prepareRelease(version, root = REPO_ROOT) {
  const nextVersion = validateReleaseVersion(version);
  const resolvedRoot = path.resolve(root);
  const identity = readReleaseIdentity(resolvedRoot);
  const previousVersion = identity.version;
  const configPath = identity.configPath ?? findTauriConfig(resolvedRoot);
  const configLabel = relative(resolvedRoot, configPath);

  const currentText = fs.readFileSync(configPath, "utf8");
  let config;
  try {
    config = JSON.parse(currentText);
  } catch (error) {
    throw new Error(`could not parse ${configLabel}: ${error.message}`);
  }

  const changed = [];
  if (config.version !== nextVersion) {
    config.version = nextVersion;
    const nextText = `${JSON.stringify(config, null, 2)}\n`;
    fs.writeFileSync(configPath, nextText, "utf8");
    changed.push(configLabel);
  }

  const report = syncVersions(resolvedRoot);
  for (const file of report.changed) {
    changed.push(file);
  }

  const verification = checkVersions(resolvedRoot);
  if (verification.mismatches.length > 0) {
    throw new Error(
      `version verification failed after preparing ${nextVersion}:\n${formatMismatches(verification)}`,
    );
  }

  // The desktop notices embed the Cargo.lock SHA-256, and Cargo.lock changes
  // when the local crate versions bump. Regenerate with the same code path as
  // `pnpm run notices` so the release commit is already consistent with
  // `pnpm run notices:check`. Only files whose content changes are written.
  const notices = refreshNotices({ root: resolvedRoot });
  if (notices.incomplete) {
    const detail = notices.missing
      .map((entry) => {
        const parts = [];
        if (entry.identifier.length > 0) {
          parts.push(`missing license identifier: ${entry.identifier.join(", ")}`);
        }
        if (entry.text.length > 0) {
          parts.push(`missing license text: ${entry.text.join(", ")}`);
        }
        return `${entry.relative}: ${parts.join("; ")}`;
      })
      .join("\n");
    throw new Error(
      `third-party notices are incomplete after preparing ${nextVersion}:\n${detail}\n` +
        "Add the missing text under third-party-licenses/, then run `pnpm run notices`.",
    );
  }
  for (const file of notices.changed) {
    if (!changed.includes(file)) changed.push(file);
  }

  const noticeErrors = [];
  if (
    !checkNotices({
      root: resolvedRoot,
      error: (message) => noticeErrors.push(String(message)),
    })
  ) {
    throw new Error(
      `third-party notices check failed after preparing ${nextVersion}:\n${noticeErrors.join("\n")}`,
    );
  }

  return {
    previousVersion,
    version: nextVersion,
    tag: expectedTag(nextVersion),
    changed,
  };
}

function usage() {
  return [
    "Usage: node scripts/prepare-semantic-release.mjs <version> [--root <dir>]",
    "",
    "Updates crates/*/tauri.conf.json to <version> (plain semver X.Y.Z),",
    "runs scripts/sync-version.mjs to synchronize package.json, Cargo.toml",
    "and Cargo.lock, verifies every copy matches, and regenerates the",
    "third-party notices whose embedded Cargo.lock hash changed.",
  ].join("\n");
}

export function parseArgs(argv) {
  const options = {
    version: null,
    root: REPO_ROOT,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--root requires a directory");
      }
      options.root = path.resolve(value);
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown argument: ${arg}`);
    } else if (options.version === null) {
      options.version = arg;
    } else {
      throw new Error(`unexpected extra argument: ${arg}`);
    }
  }

  if (!options.help && options.version === null) {
    throw new Error("missing required <version> argument");
  }

  return options;
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`Error: ${error.message}\n\n${usage()}`);
    return 2;
  }

  if (options.help) {
    console.log(usage());
    return 0;
  }

  try {
    const result = prepareRelease(options.version, options.root);
    console.log(
      `Prepared release ${result.version} (${result.tag}) from ${result.previousVersion}.`,
    );
    if (result.changed.length === 0) {
      console.log("All version copies already matched.");
    } else {
      console.log("Updated files:");
      for (const file of result.changed) {
        console.log(`  ${file}`);
      }
    }
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
