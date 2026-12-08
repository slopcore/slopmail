import assert from "node:assert/strict";
import { test } from "node:test";
import { bumpFor, bumpForAll, nextVersion, nextVersionFor } from "./next-version.mjs";

test("commit types map to bumps", () => {
  assert.equal(bumpFor("feat(web): theme toggle"), "minor");
  assert.equal(bumpFor("fix(cli): token link"), "patch");
  assert.equal(bumpFor("perf: faster list"), "patch");
  assert.equal(bumpFor("refactor(worker): tidy"), "patch");
  assert.equal(bumpFor("docs: handoff"), "none");
  assert.equal(bumpFor("test(web): happy-dom"), "none");
  assert.equal(bumpFor("ci: publish"), "none");
  assert.equal(bumpFor("chore(cli): metadata"), "none");
  assert.equal(bumpFor("release: 0.1.1"), "none");
  assert.equal(bumpFor("Make the web UI responsive"), "patch");
  assert.equal(bumpFor("Merge pull request #1 from x/y"), "none");
});

test("breaking changes", () => {
  assert.equal(bumpFor("feat(api)!: drop v1"), "major");
  assert.equal(bumpFor("refactor: x\n\nBREAKING CHANGE: config renamed"), "major");
  assert.equal(bumpFor("fix: x\n\nmentions breaking change in prose"), "patch");
});

test("largest bump wins", () => {
  assert.equal(bumpForAll(["docs: a", "fix: b", "feat: c"]), "minor");
  assert.equal(bumpForAll(["docs: a", "ci: b"]), "none");
  assert.equal(bumpForAll([]), "none");
});

test("next version", () => {
  assert.equal(nextVersion("0.1.1", "patch"), "0.1.2");
  assert.equal(nextVersion("0.1.1", "minor"), "0.2.0");
  assert.equal(nextVersion("0.1.1", "major"), "0.2.0");
  assert.equal(nextVersion("1.4.2", "major"), "2.0.0");
  assert.equal(nextVersion("1.4.2", "none"), null);
});

test("Release-As asks for an exact version", () => {
  assert.equal(nextVersionFor("0.12.3", ["feat!: slopmail 1.0\n\nRelease-As: 1.0.0"]), "1.0.0");
  assert.equal(nextVersionFor("0.12.3", ["docs: x\n\nRelease-As: 1.0.0", "fix: y"]), "1.0.0");
  assert.equal(nextVersionFor("0.12.3", ["chore: a\n\nRelease-As: 2.0.0", "chore: b\n\nRelease-As: 1.0.0"]), "2.0.0");
  // not higher than the current version: ignored, the normal bump applies
  assert.equal(nextVersionFor("1.0.0", ["fix: y\n\nRelease-As: 1.0.0"]), "1.0.1");
  assert.equal(nextVersionFor("1.0.0", ["docs: y\n\nRelease-As: 0.9.0"]), null);
  assert.equal(nextVersionFor("0.12.3", ["feat: z"]), "0.13.0");
});
