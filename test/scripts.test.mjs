import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { checkManifest, checkSource } from "../scripts/policy-check.mjs";
import { scanText } from "../scripts/secret-scan.mjs";

// Sample secrets are assembled at runtime so none ever exists in the repository.
const join = (...parts) => parts.join("");

test("secret scan recognises common credential formats", () => {
  const samples = {
    "private key": join("-----BEGIN ", "RSA PRIVATE KEY-----"),
    "AWS access key id": join("AKIA", "IOSFODNN7EXAMPLE"),
    "GitHub token": join("ghp_", "a".repeat(36)),
    "Slack token": join("xoxb-", "1234567890-abcdef"),
    "Google API key": join("AIza", "b".repeat(35)),
    "Stripe live key": join("sk_live_", "c".repeat(24)),
    "npm token": join("npm_", "d".repeat(36)),
    "sk-ant API key": join("sk-ant-", "api03-", "e".repeat(32)),
    "JSON Web Token": join("eyJ", "hbGciOiJIUzI1NiJ9", ".eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".", "f".repeat(20)),
    "hard-coded secret assignment": join("const api_key = ", '"', "q8Zr2Lm9Xw4Tn7Kp", '"')
  };
  for (const [label, sample] of Object.entries(samples)) {
    assert.ok(scanText(`prefix ${sample} suffix`).includes(label), `${label} should be detected`);
  }
});

test("secret scan ignores ordinary code", () => {
  const ordinary = [
    'const token = crypto.randomBytes(24).toString("hex");',
    "sessionToken: session.token,",
    'password: process.env.DB_PASSWORD',
    "const ghost = 'ghp'; // too short to be a token",
    "AKIA is the prefix of AWS access key ids"
  ];
  for (const line of ordinary) {
    assert.deepEqual(scanText(line), [], line);
  }
});

test("the repository itself is free of secrets", () => {
  // Same check CI runs; asserting it here keeps the scan honest when files move.
  for (const file of ["README.md", "extension/manifest.json", "backend/src/app.js"]) {
    assert.deepEqual(scanText(fs.readFileSync(file, "utf8")), [], file);
  }
});

test("policy rules flag dangerous APIs in shipped code only", () => {
  const cases = [
    ["extension/popup.js", "el.innerHTML = userInput;", /innerHTML/],
    ["extension/popup.js", "el.insertAdjacentHTML('beforeend', x)", /insertAdjacentHTML/],
    ["backend/src/app.js", "eval(code)", /eval/],
    ["backend/src/app.js", 'import { exec } from "node:child_process";', /exec/],
    ["backend/src/app.js", "spawn(cmd, args, { shell: true })", /shell: true/],
    ["backend/src/app.js", 'app.listen({ host: "0.0.0.0" })', /wildcard bind/]
  ];
  for (const [file, source, pattern] of cases) {
    const problems = checkSource(file, source);
    assert.equal(problems.length, 1, source);
    assert.match(problems[0], pattern);
  }

  assert.deepEqual(checkSource("backend/src/media-server.js", "const match = HLS_PATH.exec(req.url);"), []);
  assert.deepEqual(checkSource("backend/src/x.js", 'import { execFile, spawn } from "node:child_process";'), []);
  assert.deepEqual(checkSource("backend/test/x.test.js", "el.innerHTML = 'fixtures may do this';"), []);
});

test("manifest policy pins permissions, hosts and CSP", () => {
  const manifest = JSON.parse(fs.readFileSync("extension/manifest.json", "utf8"));
  assert.deepEqual(checkManifest(manifest), []);

  const tooBroad = {
    ...manifest,
    permissions: [...manifest.permissions, "tabs"],
    host_permissions: ["<all_urls>"],
    content_scripts: [],
    content_security_policy: {
      extension_pages: "script-src 'self' 'unsafe-eval'; connect-src http://127.0.0.1:8090 https://example.com"
    }
  };
  const problems = checkManifest(tooBroad);
  for (const pattern of [/permissions must be exactly/, /host_permissions/, /content_scripts/, /script-src/, /connect-src/]) {
    assert.ok(problems.some((problem) => pattern.test(problem)), `expected a problem matching ${pattern}`);
  }
});

test("a repeated CSP directive cannot hide the one browsers use", () => {
  const manifest = JSON.parse(fs.readFileSync("extension/manifest.json", "utf8"));
  const csp = manifest.content_security_policy.extension_pages;
  for (const hidden of ["script-src 'self' 'unsafe-eval'", "Connect-Src https://example.com"]) {
    const problems = checkManifest({ ...manifest, content_security_policy: { extension_pages: `${hidden}; ${csp}` } });
    assert.ok(problems.some((problem) => /must not repeat/.test(problem)), hidden);
    assert.equal(problems.length, 2, "the first copy is also checked against the policy");
  }
});
