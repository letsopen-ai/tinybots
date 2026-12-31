import assert from "node:assert/strict";
import test from "node:test";

import {
  cleanupMergedReleaseLabels,
  PENDING_LABEL,
  releaseVersionFromTitle,
} from "../release-please-cleanup.mjs";

test("release PR titles yield their version", () => {
  assert.equal(releaseVersionFromTitle("chore(main): release 0.4.0"), "0.4.0");
  assert.equal(releaseVersionFromTitle("chore(main): release 0.4.0 (#284)"), "0.4.0");
  assert.equal(releaseVersionFromTitle("chore(main): release 1.2.3-rc.1"), "1.2.3-rc.1");
  assert.equal(releaseVersionFromTitle("chore(main): release 1.2.3-rc.1 (#12)"), "1.2.3-rc.1");
  assert.equal(releaseVersionFromTitle("ci(release): something else"), null);
  assert.equal(releaseVersionFromTitle("chore(main): release not-a-version"), null);
  assert.equal(releaseVersionFromTitle(""), null);
});

test("clears the pending label only from merged release PRs whose tag exists", () => {
  const removed = [];
  const logs = [];
  const tags = new Set(["v0.4.0"]);
  const cleared = cleanupMergedReleaseLabels(
    [
      { number: 284, title: "chore(main): release 0.4.0" },
      { number: 285, title: "chore(main): release 0.5.0" },
      { number: 283, title: "Add Grok Build local agent support (#281)" },
    ],
    {
      tagExists: (tag) => tags.has(tag),
      removeLabel: (number, label) => removed.push([number, label]),
      log: (message) => logs.push(message),
    },
  );
  assert.equal(cleared, 1);
  assert.deepEqual(removed, [[284, PENDING_LABEL]]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /#284/);
  assert.match(logs[0], /v0\.4\.0/);
});

test("does nothing when there are no pending merged release PRs", () => {
  const cleared = cleanupMergedReleaseLabels([], {
    tagExists: () => {
      throw new Error("should not check tags");
    },
    removeLabel: () => {
      throw new Error("should not remove labels");
    },
  });
  assert.equal(cleared, 0);
});
