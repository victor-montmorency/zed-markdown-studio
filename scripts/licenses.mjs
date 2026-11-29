// Writes the licenses of everything built into the server binary (or extension):
//   node scripts/licenses.mjs THIRD_PARTY_LICENSES
//   node scripts/licenses.mjs OUTPUT --extension
// Fails on a license that is not known to be compatible with GPL-3.0-or-later.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPATIBLE = new Set([
  "0BSD", "Apache-2.0", "Apache-2.0 WITH LLVM-exception", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0",
  "CC0-1.0", "GPL-3.0-or-later", "ISC", "MIT", "MPL-2.0", "Unicode-3.0", "Unlicense", "Zlib",
]);
// Packages that ship a license file but name no license in their manifest.
const UNDECLARED = { khroma: "MIT" };

/** Whether one alternative of an SPDX expression is entirely compatible. */
function compatible(expression) {
  // Cargo's older "A/B" means "A OR B".
  const spec = expression.replaceAll("/", " OR ");
  // Handles the one level of parentheses that occurs: "(A OR B) AND C".
  const group = /^\(([^()]*)\) AND (.*)$/.exec(spec);
  if (group) return compatible(group[1]) && compatible(group[2]);
  return spec
    .replace(/^\((.*)\)$/, "$1")
    .split(" OR ")
    .some((choice) => choice.split(" AND ").every((id) => COMPATIBLE.has(id.trim())));
}

function texts(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((f) => f.isFile() && /^(licen[sc]e|copying|notice|unlicense)/i.test(f.name))
    .map((f) => readFileSync(join(directory, f.name), "utf8").trim())
    .sort();
}

function npmPackages() {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const listed = execFileSync(npm, ["ls", "--omit=dev", "--all", "--parseable"], {
    cwd: join(repo, "web"),
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  // The first line is the project itself.
  return listed.trim().split(/\r?\n/).slice(1).map((directory) => {
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return { name: manifest.name, version: manifest.version, license: manifest.license ?? UNDECLARED[manifest.name], directory };
  });
}

function crates(directory = repo) {
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
      cwd: directory,
      encoding: "utf8",
      maxBuffer: 1 << 27,
    }),
  );
  const packages = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
  // Walk the normal dependencies: build and test ones are not shipped.
  const found = new Set();
  const queue = [...metadata.workspace_members];
  while (queue.length) {
    const id = queue.pop();
    if (found.has(id)) continue;
    found.add(id);
    for (const dep of nodes.get(id).deps) {
      if (dep.dep_kinds.some((k) => k.kind === null)) queue.push(dep.pkg);
    }
  }
  for (const id of metadata.workspace_members) found.delete(id);
  return [...found].map((id) => {
    const p = packages.get(id);
    return { name: p.name, version: p.version, license: p.license, directory: dirname(p.manifest_path) };
  });
}

const output = process.argv[2];
if (!output) throw new Error("usage: node scripts/licenses.mjs OUTPUT [--extension]");
const packages = process.argv.includes("--extension")
  ? crates(join(repo, "extension"))
  : [...crates(), ...npmPackages()];
const all = packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const refused = all.filter((p) => typeof p.license !== "string" || !compatible(p.license));
if (refused.length) {
  for (const p of refused) console.error(`check the license of ${p.name} ${p.version}: ${JSON.stringify(p.license)}`);
  process.exit(1);
}
const sections = all.map((p) => {
  const body = texts(p.directory).join("\n\n") || "(The package ships no license file.)";
  return `${"=".repeat(78)}\n${p.name} ${p.version} (${p.license})\n${"=".repeat(78)}\n\n${body}\n`;
});
writeFileSync(
  output,
  "Markdown Studio is licensed under GPL-3.0-or-later. It includes the software below.\n" +
    "Where a package offers a choice of licenses, a GPL-compatible one is used.\n\n" +
    sections.join("\n"),
);
console.log(`${all.length} packages written to ${output}`);
