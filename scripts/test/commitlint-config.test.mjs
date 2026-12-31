import assert from "node:assert/strict";
import test from "node:test";

import lint from "@commitlint/lint";
import conventionalCommits from "conventional-changelog-conventionalcommits";

import config from "../../commitlint.config.mjs";

// The CLI resolves parserPreset from the config file; when calling
// @commitlint/lint directly, pass the same preset parser options.
const { parser: parserOpts } = await conventionalCommits();

async function lintMessage(message) {
  return lint(message, config.rules, { parserOpts });
}

test("accepts conventional commit titles used in this repository", async () => {
  const valid = [
    "chore(release): 0.4.0 [skip ci]",
    "feat(cloud,node): raise concurrency limits and drop per-bot chat cap (#260) (#278)",
    "fix(web): make idle mobile composer a rounded rectangle (#246)",
    "feat(ci): add conventional commit checks and semantic-release configuration",
    "feat(api)!: drop the legacy route",
    "docs: document the release flow",
    `fix(web): ${"a".repeat(110)}`,
  ];
  for (const message of valid) {
    const result = await lintMessage(message);
    assert.equal(result.valid, true, `${message}\n${JSON.stringify(result.errors)}`);
  }
});

test("rejects messages that are not conventional commits", async () => {
  const invalid = [
    "Update stuff",
    "feat missing colon",
    "Feat(web): uppercase type",
    "wip(web): unknown type",
    "feat(web): Subject starts uppercase",
    "feat(web): trailing period.",
    "feat(web): ",
    `fix(web): ${"a".repeat(121)}`,
  ];
  for (const message of invalid) {
    const result = await lintMessage(message);
    assert.equal(result.valid, false, `expected rejection: ${message}`);
    assert.ok(result.errors.length > 0);
  }
});

test("allows long body and footer paragraphs but still parses breaking changes", async () => {
  const longLine = "word ".repeat(60).trim();
  const withBody = `fix(web): keep long squash bodies readable\n\n${longLine}\n\nBREAKING CHANGE: ${longLine}`;
  const result = await lintMessage(withBody);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.errors.length, 0);
});
