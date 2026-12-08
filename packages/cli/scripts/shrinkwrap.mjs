// Builds packages/cli/npm-shrinkwrap.json from the repo's package-lock.json.
//
// npm ignores a package's lockfile when someone installs it (`npx slopmail`), but it honours a published
// npm-shrinkwrap.json. So users get exactly the dependency tree CI tested, each package checked against
// its sha512 integrity, and nothing newer than the repo's min-release-age let into the lockfile.
//
// `npm shrinkwrap` doesn't work inside a workspace, so this walks the root lockfile from the CLI's
// production dependencies using Node's lookup rules and keeps only what it reaches.

const CLI_DIR = "packages/cli";

/** Where `name` resolves from the lockfile location `from` ("" is the repo root). */
function resolve(packages, from, name) {
  let dir = from;
  for (;;) {
    const key = (dir ? `${dir}/` : "") + `node_modules/${name}`;
    if (packages[key]) return key;
    if (!dir) return null;
    const i = dir.lastIndexOf("/node_modules/");
    if (i >= 0) dir = dir.slice(0, i);
    else if (dir.startsWith("node_modules/")) dir = "";
    else if (dir === CLI_DIR) dir = "";
    else throw new Error(`shrinkwrap: unexpected lockfile location ${dir}`);
  }
}

/** Dependency edges of a lock entry: [name, optional]. Optional peers are left out (npm skips them too). */
function edges(entry) {
  const out = [];
  for (const name of Object.keys(entry.dependencies ?? {})) out.push([name, false]);
  for (const name of Object.keys(entry.optionalDependencies ?? {})) out.push([name, true]);
  for (const name of Object.keys(entry.peerDependencies ?? {})) {
    if (!entry.peerDependenciesMeta?.[name]?.optional) out.push([name, false]);
  }
  return out;
}

/**
 * @param {{packages: Record<string, any>}} lock  the root package-lock.json
 * @param {{name: string, version: string, license?: string, dependencies?: Record<string,string>, bin?: any, engines?: any}} pkg  packages/cli/package.json
 */
export function buildShrinkwrap(lock, pkg) {
  const packages = lock.packages;
  if (!packages?.[CLI_DIR]) throw new Error(`shrinkwrap: ${CLI_DIR} is not in package-lock.json`);

  // Walk twice: everything reachable, then what's reachable without crossing an optional edge.
  const walk = (followOptional) => {
    const seen = new Set();
    const visit = (from, entry) => {
      for (const [name, optional] of edges(entry)) {
        if (optional && !followOptional) continue;
        const key = resolve(packages, from, name);
        if (!key) {
          if (optional) continue;
          throw new Error(`shrinkwrap: ${name} (needed by ${from || "root"}) is not in package-lock.json`);
        }
        if (seen.has(key)) continue;
        seen.add(key);
        visit(key, packages[key]);
      }
    };
    visit(CLI_DIR, { dependencies: pkg.dependencies ?? {} });
    return seen;
  };
  const all = walk(true);
  const required = walk(false);

  const out = {};
  for (const key of [...all].sort()) {
    const entry = { ...packages[key] };
    if (entry.link) throw new Error(`shrinkwrap: ${key} is a workspace link`);
    if (!entry.resolved || !entry.integrity) throw new Error(`shrinkwrap: ${key} has no resolved URL or integrity`);
    // The workspace's dev/peer flags don't apply here: from the CLI everything reached is production.
    delete entry.dev;
    delete entry.devOptional;
    delete entry.peer;
    delete entry.optional;
    if (!required.has(key)) entry.optional = true;
    const outKey = key.startsWith(`${CLI_DIR}/`) ? key.slice(CLI_DIR.length + 1) : key;
    if (out[outKey]) throw new Error(`shrinkwrap: ${outKey} is reached at two versions`);
    out[outKey] = entry;
  }

  const root = { name: pkg.name, version: pkg.version };
  for (const field of ["license", "dependencies", "bin", "engines"]) {
    if (pkg[field] !== undefined) root[field] = pkg[field];
  }
  return {
    name: pkg.name,
    version: pkg.version,
    lockfileVersion: 3,
    requires: true,
    packages: { "": root, ...out },
  };
}
