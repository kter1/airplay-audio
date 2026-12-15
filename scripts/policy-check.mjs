// Enforces the project's security invariants in CI, so a regression fails the build
// instead of depending on a reviewer noticing it. Reports every violation at once.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BACKEND_ORIGIN = "http://127.0.0.1:8090";

/** Rules for shipped code. Tests are exempt: they legitimately contain attack strings. */
export const SOURCE_RULES = [
  { label: "innerHTML/outerHTML assignment", regex: /\.(?:inner|outer)HTML\s*=/ },
  { label: "insertAdjacentHTML or document.write", regex: /\.insertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\(/ },
  { label: "eval or new Function", regex: /\beval\s*\(|\bnew\s+Function\s*\(/ },
  {
    label: "child_process exec (runs through a shell)",
    regex: /import\s*\{[^}]*\bexec(?:Sync)?\b[^}]*\}\s*from\s*["'](?:node:)?child_process["']|\.exec(?:Sync)?\s*\(\s*`/
  },
  { label: "spawn with shell: true", regex: /\bshell\s*:\s*true\b/ },
  { label: "wildcard bind address", regex: /\b0\.0\.0\.0\b|\bhost\s*:\s*["']::["']/ }
];

const SHIPPED_CODE = /^(?:extension\/|backend\/src\/|backend\/tools\/).+\.(?:js|mjs|html|json)$/;

export function checkSource(relativePath, content) {
  if (!SHIPPED_CODE.test(relativePath)) {
    return [];
  }
  return SOURCE_RULES.filter(({ regex }) => regex.test(content)).map(
    ({ label }) => `${relativePath}: disallowed ${label}`
  );
}

function sameList(actual, expected) {
  return JSON.stringify([...(actual ?? [])].sort()) === JSON.stringify([...expected].sort());
}

export function checkManifest(manifest) {
  const problems = [];
  const expectedPermissions = ["offscreen", "storage", "tabCapture"];
  if (!sameList(manifest.permissions, expectedPermissions)) {
    problems.push(`manifest permissions must be exactly ${JSON.stringify(expectedPermissions)}`);
  }
  const expectedHosts = [`${BACKEND_ORIGIN}/*`];
  if (!sameList(manifest.host_permissions, expectedHosts)) {
    problems.push(`manifest host_permissions must be exactly ${JSON.stringify(expectedHosts)}`);
  }
  for (const key of [
    "content_scripts",
    "externally_connectable",
    "web_accessible_resources",
    "optional_permissions",
    "optional_host_permissions"
  ]) {
    if (key in manifest) {
      problems.push(`manifest must not declare ${key}`);
    }
  }

  const csp = manifest.content_security_policy?.extension_pages ?? "";
  const directives = {};
  for (const directive of csp.split(";")) {
    const [rawName, ...values] = directive.trim().split(/\s+/);
    const name = rawName.toLowerCase();
    if (!name) {
      continue;
    }
    // Browsers use the first copy of a directive and ignore the rest.
    if (Object.hasOwn(directives, name)) {
      problems.push(`extension CSP must not repeat ${name}`);
      continue;
    }
    directives[name] = values;
  }
  if (!sameList(directives["script-src"], ["'self'"])) {
    problems.push("extension CSP script-src must be 'self' only");
  }
  const allowedConnect = new Set([BACKEND_ORIGIN, BACKEND_ORIGIN.replace("http:", "ws:")]);
  const connect = directives["connect-src"] ?? [];
  if (connect.length === 0 || connect.some((source) => !allowedConnect.has(source))) {
    problems.push(`extension CSP connect-src must only allow ${[...allowedConnect].join(" ")}`);
  }
  return problems;
}

export function runPolicyCheck(repoRoot = path.resolve(".")) {
  const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
  const trackedFiles = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry && fs.existsSync(path.join(repoRoot, entry)));

  const problems = trackedFiles.flatMap((relativePath) => checkSource(relativePath, read(relativePath)));
  problems.push(...checkManifest(JSON.parse(read("extension/manifest.json"))));

  if (!read("extension/lib/config.js").includes(`export const BACKEND_URL = "${BACKEND_ORIGIN}";`)) {
    problems.push(`extension/lib/config.js must pin BACKEND_URL to ${BACKEND_ORIGIN}`);
  }
  if (!read("backend/src/config.js").includes('export const LOOPBACK_HOST = "127.0.0.1";')) {
    problems.push("backend/src/config.js must pin LOOPBACK_HOST to 127.0.0.1");
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const problems = runPolicyCheck();
  if (problems.length > 0) {
    console.error(`Policy scan failed:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    process.exit(1);
  }
  console.log("Policy scan passed.");
}
