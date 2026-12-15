// Fails CI if a tracked text file contains something shaped like a credential.
// Patterns target well-known token formats plus quoted secret assignments; the test
// suite builds its sample secrets at runtime so they never appear in the repository.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SECRET_PATTERNS = [
  { label: "private key", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/ },
  { label: "AWS access key id", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "GitHub token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { label: "Slack token", regex: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "Stripe live key", regex: /\b[rs]k_live_[0-9A-Za-z]{20,}\b/ },
  { label: "npm token", regex: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { label: "sk-ant API key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { label: "OpenAI API key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}\b/ },
  { label: "JSON Web Token", regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  {
    label: "hard-coded secret assignment",
    regex: /\b(?:api[_-]?key|secret|passw(?:or)?d|auth[_-]?token|access[_-]?token)["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i
  }
];

const TEXT_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".json", ".md", ".html", ".css", ".svg", ".yml", ".yaml", ".txt", ".sh", ".env"
]);

const SELF = "scripts/secret-scan.mjs";

/** Returns the label of every secret pattern found in `text`. */
export function scanText(text) {
  return SECRET_PATTERNS.filter(({ regex }) => regex.test(text)).map(({ label }) => label);
}

export function scanRepository(repoRoot = path.resolve(".")) {
  const trackedFiles = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const findings = [];
  for (const relativePath of trackedFiles) {
    if (relativePath === SELF || !TEXT_EXTENSIONS.has(path.extname(relativePath))) {
      continue;
    }
    const absolutePath = path.join(repoRoot, relativePath);
    if (!fs.existsSync(absolutePath)) {
      continue; // Deleted in the working tree but not yet committed.
    }
    for (const label of scanText(fs.readFileSync(absolutePath, "utf8"))) {
      findings.push({ path: relativePath, label });
    }
  }
  return findings;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const findings = scanRepository();
  if (findings.length > 0) {
    console.error("Secret scan failed:");
    for (const finding of findings) {
      console.error(`- ${finding.path}: ${finding.label}`);
    }
    process.exit(1);
  }
  console.log("Secret scan passed.");
}
