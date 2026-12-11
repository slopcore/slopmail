import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs build script without types
import { buildShrinkwrap } from "../scripts/shrinkwrap.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliDir, "../..");

const entry = (version: string, extra: Record<string, unknown> = {}) => ({
  version,
  resolved: `https://registry.npmjs.org/x/-/x-${version}.tgz`,
  integrity: `sha512-${version}`,
  ...extra,
});

describe("buildShrinkwrap", () => {
  it("keeps only what the CLI's production deps reach, with workspace flags reset", () => {
    const lock = {
      packages: {
        "": { workspaces: ["packages/*"] },
        "packages/cli": { name: "slopmail", version: "1.0.0" },
        "node_modules/a": entry("1.0.0", { dev: true, dependencies: { b: "^1" }, optionalDependencies: { c: "^1" } }),
        "node_modules/b": entry("1.0.0", { dev: true, peer: true }),
        "node_modules/c": entry("1.0.0", { devOptional: true, optional: true }),
        "node_modules/a/node_modules/b": entry("2.0.0"),
        "node_modules/unrelated": entry("1.0.0"),
        "packages/cli/node_modules/d": entry("3.0.0", { dev: true }),
        "node_modules/d": entry("1.0.0"),
      },
    };
    const pkg = { name: "slopmail", version: "1.2.3", license: "MIT", dependencies: { a: "^1", d: "^3" } };
    const sw = buildShrinkwrap(lock, pkg);

    expect(sw.lockfileVersion).toBe(3);
    expect(sw.packages[""]).toEqual({ name: "slopmail", version: "1.2.3", license: "MIT", dependencies: pkg.dependencies });
    expect(Object.keys(sw.packages).sort()).toEqual([
      "",
      "node_modules/a",
      "node_modules/a/node_modules/b",
      "node_modules/c",
      "node_modules/d",
    ]);
    // a's nested b@2 wins over the hoisted b@1, and the CLI's own d@3 over the root d@1.
    expect(sw.packages["node_modules/a/node_modules/b"].version).toBe("2.0.0");
    expect(sw.packages["node_modules/d"].version).toBe("3.0.0");
    expect(sw.packages["node_modules/a"].dev).toBeUndefined();
    expect(sw.packages["node_modules/d"].dev).toBeUndefined();
    expect(sw.packages["node_modules/c"]).toMatchObject({ optional: true });
    expect(sw.packages["node_modules/c"].devOptional).toBeUndefined();
    expect(sw.packages["node_modules/a"].optional).toBeUndefined();
  });

  it("refuses a missing required dependency or one without an integrity hash", () => {
    const base = { "packages/cli": {} };
    expect(() =>
      buildShrinkwrap({ packages: base }, { name: "s", version: "1", dependencies: { gone: "1" } }),
    ).toThrow(/gone/);
    expect(() =>
      buildShrinkwrap(
        { packages: { ...base, "node_modules/x": { version: "1", resolved: "u" } } },
        { name: "s", version: "1", dependencies: { x: "1" } },
      ),
    ).toThrow(/integrity/);
  });

  it("pins every package the published CLI installs, from the real lockfile", () => {
    const lock = JSON.parse(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8"));
    const sw = buildShrinkwrap(lock, pkg);
    const keys = Object.keys(sw.packages).filter((k) => k !== "");

    // The CLI talks to the Cloudflare API itself, so `npx slopmail` installs nothing else.
    expect(keys).toEqual([]);
    for (const key of keys) {
      expect(sw.packages[key].integrity, key).toMatch(/^sha512-/);
      expect(sw.packages[key].resolved, key).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    }
    // @clack/prompts is bundled into dist/cli.js, so users don't download it.
    expect(keys.some((k) => k.includes("@clack/"))).toBe(false);
  });
});
