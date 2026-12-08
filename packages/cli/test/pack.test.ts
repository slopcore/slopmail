import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliDir, "../..");

interface PackFileEntry {
  path: string;
  size: number;
  mode: number;
}

interface PackEntry {
  id: string;
  name: string;
  version: string;
  size: number;
  unpackedSize: number;
  filename: string;
  files: PackFileEntry[];
}

function runPackDryRun(): PackEntry {
  const cacheDir = path.join(os.tmpdir(), "slopmail-pack-test-cache");
  const stdout = execFileSync(
    "npm",
    ["pack", "--dry-run", "--json", "--cache", cacheDir, "-w", "packages/cli"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const parsed = JSON.parse(stdout) as PackEntry[];
  expect(Array.isArray(parsed)).toBe(true);
  expect(parsed.length).toBe(1);
  return parsed[0];
}

describe("npm pack contents and package metadata", () => {
  it.runIf(process.env.SLOPMAIL_BUILD_TEST === "1")(
    "packs dist/cli.js, README.md, and every payload file without unwanted files or oversized artifacts",
    () => {
      if (!existsSync(path.join(cliDir, "dist/cli.js"))) {
        execFileSync("npm", ["run", "build", "-w", "packages/cli"], {
          cwd: repoRoot,
          stdio: "pipe",
        });
      }

      const packed = runPackDryRun();
    const paths = packed.files.map((f) => f.path);

    expect(packed.name).toBe("slopmail");

    // Required entry point, README, and payload files
    expect(paths).toContain("package.json");
    expect(paths).toContain("README.md");
    expect(paths).toContain("dist/cli.js");
    expect(paths).toContain("npm-shrinkwrap.json");
    expect(paths).toContain("dist/payload/worker/index.js");
    expect(paths).toContain("dist/payload/web/index.html");
    expect(paths).toContain("dist/payload/scheduler/index.js");
    expect(paths).toContain("dist/payload/version.json");
    expect(
      paths.some((p) => /^dist\/payload\/migrations\/.+\.sql$/.test(p)),
    ).toBe(true);

    // Must not include src/, test files, or .env files
    for (const file of packed.files) {
      expect(file.path).not.toMatch(/^src\//);
      expect(file.path).not.toMatch(/^test\//);
      expect(file.path).not.toMatch(/\.test\.[cm]?[jt]sx?$/);
      expect(file.path).not.toMatch(/(^|\/)\.env(\.|$)/);
      expect(file.size).toBeLessThan(20 * 1024 * 1024);
    }

    // Total tarball and unpacked size below 15 MB (wrangler is an external dependency)
    expect(packed.size).toBeLessThan(15 * 1024 * 1024);
    expect(packed.unpackedSize).toBeLessThan(15 * 1024 * 1024);
    },
    120_000,
  );

  it("declares complete npm package metadata and uses files instead of .npmignore", () => {
    expect(existsSync(path.join(cliDir, ".npmignore"))).toBe(false);

    const pkg = JSON.parse(
      readFileSync(path.join(cliDir, "package.json"), "utf8"),
    ) as {
      name?: string;
      bin?: Record<string, string>;
      engines?: Record<string, string>;
      files?: string[];
      keywords?: string[];
      license?: string;
      repository?: string | { type?: string; url?: string; directory?: string };
      scripts?: Record<string, string>;
    };

    expect(pkg.name).toBe("slopmail");
    expect(pkg.bin?.slopmail).toMatch(/^\.?\/?dist\/cli\.js$/);
    expect(pkg.engines?.node).toBe(">=20");
    expect(pkg.files).toContain("dist");
    expect(Array.isArray(pkg.keywords) && pkg.keywords.length > 0).toBe(true);
    expect(typeof pkg.license === "string" && pkg.license.length > 0).toBe(true);

    const repoUrl =
      typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
    expect(repoUrl).toContain("github.com/slopcore/slopmail");

    expect(pkg.scripts?.prepublishOnly).toBe("npm run build");
  });
});
