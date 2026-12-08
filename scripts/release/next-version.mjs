#!/usr/bin/env node
// Works out the next release from conventional commit subjects/bodies since the last v* tag.
//   feat → minor · fix/perf/refactor/revert or a non-conventional message → patch
//   "type!:" or "BREAKING CHANGE:" → major (minor while the version is 0.x)
//   docs/test/ci/chore/style/build/release → no release
//   a "Release-As: X.Y.Z" line in a body asks for exactly that version (e.g. 1.0.0), if it is higher
// CLI: prints the next version, or nothing when no release is due.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RANK = { none: 0, patch: 1, minor: 2, major: 3 };
const NO_RELEASE = new Set(["docs", "test", "tests", "ci", "chore", "style", "build", "release"]);
const HEADER = /^(\w+)(?:\([^)]*\))?(!)?:\s/;

/** The bump one commit asks for. */
export function bumpFor(message) {
  const [subject = "", ...rest] = message.trim().split("\n");
  const body = rest.join("\n");
  const m = HEADER.exec(subject);
  if (m?.[2] || /^BREAKING[ -]CHANGE:/m.test(body)) return "major";
  if (!m) return /^Merge /.test(subject) ? "none" : "patch";
  const type = m[1].toLowerCase();
  if (type === "feat") return "minor";
  if (NO_RELEASE.has(type)) return "none";
  return "patch";
}

/** The largest bump across commits. */
export function bumpForAll(messages) {
  return messages.map(bumpFor).reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "none");
}

export function nextVersion(current, bump) {
  const [maj, min, pat] = current.split("-")[0].split(".").map(Number);
  if (bump === "none") return null;
  // Before 1.0, a breaking change is a minor bump (semver's 0.x convention).
  if (bump === "major" && maj === 0) bump = "minor";
  if (bump === "major") return `${maj + 1}.0.0`;
  if (bump === "minor") return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

function parse(v) {
  return v.split("-")[0].split(".").map(Number);
}

function higher(a, b) {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The next version: the highest "Release-As:" above current, else current bumped by the commits. */
export function nextVersionFor(current, messages) {
  const asked = messages
    .flatMap((m) => [...m.matchAll(/^Release-As:\s*(\d+\.\d+\.\d+)\s*$/gim)].map((x) => x[1]))
    .filter((v) => higher(v, current))
    .sort((a, b) => (higher(a, b) ? -1 : 1));
  return asked[0] ?? nextVersion(current, bumpForAll(messages));
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pkg = JSON.parse(readFileSync("packages/cli/package.json", "utf8"));
  let last = "";
  try {
    last = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*");
  } catch {
    // no release tag yet: consider every commit
  }
  const range = last ? `${last}..HEAD` : "HEAD";
  const raw = git("log", range, "--no-merges", "--format=%B%x00");
  const messages = raw.split("\0").map((s) => s.trim()).filter(Boolean);
  const bump = bumpForAll(messages);
  const next = nextVersionFor(pkg.version, messages);
  console.error(`last tag ${last || "(none)"} · ${messages.length} commit(s) · bump ${bump}`);
  if (next) console.log(next);
}
