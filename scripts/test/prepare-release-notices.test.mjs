import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { NOTICE_FILES } from "../notices.mjs";
import { prepareRelease } from "../prepare-semantic-release.mjs";
import { readReleaseIdentity } from "../sync-version.mjs";
import { REPO_ROOT, populateReleaseFixture } from "./release-fixture.mjs";

const DESKTOP_NOTICES = NOTICE_FILES.filter((file) => file.startsWith("crates/tinybots-node/"));
const OTHER_NOTICES = NOTICE_FILES.filter((file) => !DESKTOP_NOTICES.includes(file));

function runNode(root, args) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    shell: false,
  });
  if (result.error) throw result.error;
  return result;
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function lockHashInNotice(content) {
  const match = content.match(/Cargo\.lock SHA-256: `([0-9a-f]{64})`/);
  assert.ok(match, "notice has no Cargo.lock SHA-256 line");
  return match[1];
}

test("prepareRelease 0.3.1 -> 0.4.2 regenerates only desktop notices and passes version:check and notices:check", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-prepare-notices-"));
  try {
    populateReleaseFixture(root);
    // Bring the copied real tree to the baseline version for this scenario.
    prepareRelease("0.3.1", root);

    const baseline = new Map(
      NOTICE_FILES.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]),
    );
    const untouchedMtime = new Date("2020-01-01T00:00:00.000Z");
    for (const file of OTHER_NOTICES) {
      fs.utimesSync(path.join(root, file), untouchedMtime, untouchedMtime);
    }

    const result = prepareRelease("0.4.2", root);
    assert.equal(result.previousVersion, "0.3.1");
    assert.equal(result.version, "0.4.2");
    assert.equal(result.tag, "v0.4.2");
    assert.equal(readReleaseIdentity(root).version, "0.4.2");

    // The returned changed list is complete and has no duplicates: the version
    // files plus exactly the desktop notices whose embedded hash changed.
    assert.equal(new Set(result.changed).size, result.changed.length, `duplicate changed entry: ${result.changed}`);
    assert.deepEqual(result.changed, [
      path.join("crates", "tinybots-node", "tauri.conf.json"),
      "package.json",
      "Cargo.toml",
      "Cargo.lock",
      ...DESKTOP_NOTICES,
    ]);
    assert.deepEqual(result.changed.filter((file) => NOTICE_FILES.includes(file)), DESKTOP_NOTICES);

    const newLockHash = sha256File(path.join(root, "Cargo.lock"));
    for (const file of DESKTOP_NOTICES) {
      const before = baseline.get(file);
      const after = fs.readFileSync(path.join(root, file), "utf8");
      const oldLockHash = lockHashInNotice(before);
      assert.notEqual(oldLockHash, newLockHash, `${file} fixture did not change the Cargo.lock hash`);
      assert.equal(lockHashInNotice(after), newLockHash, `${file} embeds a stale Cargo.lock hash`);
      // A version bump only changes the embedded Cargo.lock hash.
      assert.equal(
        after.replace(`Cargo.lock SHA-256: \`${newLockHash}\``, "Cargo.lock SHA-256: <hash>"),
        before.replace(`Cargo.lock SHA-256: \`${oldLockHash}\``, "Cargo.lock SHA-256: <hash>"),
        `${file} changed beyond the Cargo.lock hash`,
      );
    }

    // Notices that do not embed the local lock hash are neither returned nor
    // rewritten (their mtime stays untouched).
    assert.equal(OTHER_NOTICES.length, 3);
    for (const file of OTHER_NOTICES) {
      const target = path.join(root, file);
      assert.equal(fs.readFileSync(target, "utf8"), baseline.get(file), `${file} content changed`);
      assert.equal(fs.statSync(target).mtimeMs, untouchedMtime.getTime(), `${file} was rewritten`);
      assert.equal(result.changed.includes(file), false, `${file} should not be reported as changed`);
    }

    // The same checks the Release Gate runs pass on the prepared tree.
    const versionCheck = runNode(root, ["scripts/sync-version.mjs", "--check"]);
    assert.equal(
      versionCheck.status,
      0,
      `version:check failed:\nstdout:\n${versionCheck.stdout}\nstderr:\n${versionCheck.stderr}`,
    );
    const noticesCheck = runNode(root, ["scripts/notices.mjs", "--check"]);
    assert.equal(
      noticesCheck.status,
      0,
      `notices:check failed:\nstdout:\n${noticesCheck.stdout}\nstderr:\n${noticesCheck.stderr}`,
    );
    assert.match(noticesCheck.stdout, /Third-party notices are up to date\./);

    // Running prepare again at the same version is a no-op for both versions
    // and notices: nothing is rewritten or returned.
    const prepared = new Map(
      NOTICE_FILES.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]),
    );
    const again = prepareRelease("0.4.2", root);
    assert.deepEqual(again.changed, []);
    for (const file of NOTICE_FILES) {
      assert.equal(fs.readFileSync(path.join(root, file), "utf8"), prepared.get(file));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("@semantic-release/git assets include every notice file prepareRelease can change", () => {
  const config = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".releaserc.json"), "utf8"));
  const gitPlugin = config.plugins.find(
    (entry) => Array.isArray(entry) && entry[0] === "@semantic-release/git",
  );
  assert.ok(gitPlugin, "missing @semantic-release/git plugin");
  const assets = gitPlugin[1].assets;
  assert.ok(Array.isArray(assets));
  assert.deepEqual([...NOTICE_FILES].sort(), [
    "crates/tinybots-node/THIRD_PARTY_NOTICES.md",
    "crates/tinybots-node/packaging/linux/THIRD_PARTY_NOTICES.md",
    "crates/tinybots-node/packaging/windows/THIRD_PARTY_NOTICES.md",
    "packages/cloud/THIRD_PARTY_NOTICES.md",
    "packages/web/THIRD_PARTY_NOTICES.md",
    "packages/web/public/THIRD_PARTY_NOTICES.md",
  ]);
  for (const file of NOTICE_FILES) {
    assert.ok(assets.includes(file), `@semantic-release/git assets is missing ${file}`);
  }
});
