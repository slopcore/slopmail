import pkg from "../package.json" with { type: "json" };

export const CLI_VERSION: string = pkg.version;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseVersion(input: string): ParsedVersion {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(input.trim());
  if (!match) {
    throw new Error(`Invalid semver version: ${input}`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = parseVersion(a);
  const pb = parseVersion(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease !== null && pb.prerelease === null) return -1;
  if (pa.prerelease === null && pb.prerelease !== null) return 1;
  return pa.prerelease! < pb.prerelease! ? -1 : 1;
}
