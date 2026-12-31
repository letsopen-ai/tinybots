#!/usr/bin/env node
// Clear `autorelease: pending` from merged release PRs once their tag exists.
//
// Release Please normally removes that label in its release-creation path.
// Here it runs in PR-only mode (skip-github-release), so it never creates the
// tag/release itself. In release-please 17.3.0, createPullRequests() aborts
// while any merged release PR still carries `autorelease: pending`, which
// would stop every future release PR. The tag-triggered release.yml remains
// the publisher; this cleanup runs before release-please on pushes to main.

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const PENDING_LABEL = "autorelease: pending";
const RELEASE_TITLE =
  /^chore\(main\): release (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?: \(#\d+\))?$/;

export function releaseVersionFromTitle(title) {
  const match = RELEASE_TITLE.exec(String(title ?? "").trim());
  return match ? match[1] : null;
}

// Pure core so the decision can be tested without GitHub or git.
export function cleanupMergedReleaseLabels(
  pullRequests,
  { tagExists, removeLabel, log = () => {} },
) {
  let cleared = 0;
  for (const pullRequest of pullRequests) {
    const version = releaseVersionFromTitle(pullRequest.title);
    if (version === null) continue;
    const tag = `v${version}`;
    if (!tagExists(tag)) continue;
    removeLabel(pullRequest.number, PENDING_LABEL);
    cleared += 1;
    log(`cleared ${PENDING_LABEL} from merged release PR #${pullRequest.number} (${tag} exists)`);
  }
  return cleared;
}

function runGh(args) {
  return execFileSync("gh", args, { encoding: "utf8" });
}

export function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  const listed = runGh([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "merged",
    "--label",
    PENDING_LABEL,
    "--limit",
    "50",
    "--json",
    "number,title",
  ]);
  const pullRequests = JSON.parse(listed || "[]");
  const cleared = cleanupMergedReleaseLabels(pullRequests, {
    tagExists(tag) {
      try {
        execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], {
          stdio: "ignore",
        });
        return true;
      } catch {
        return false;
      }
    },
    removeLabel(number, label) {
      // The issues labels endpoint also works on merged pull requests;
      // `gh pr edit` goes through GraphQL updatePullRequest, which is meant
      // for open pull requests.
      runGh([
        "api",
        "--method",
        "DELETE",
        `repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`,
      ]);
    },
    log(message) {
      console.log(message);
    },
  });
  console.log(`Cleared ${PENDING_LABEL} from ${cleared} merged release pull request(s).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
