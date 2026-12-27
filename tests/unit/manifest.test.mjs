import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "../..");
const MANIFEST_PATH = path.join(ROOT_DIR, "manifest.json");

function loadManifest() {
  const raw = fs.readFileSync(MANIFEST_PATH, "utf8");
  return JSON.parse(raw);
}

function assertPathOrGlobExists(relPattern) {
  assert.equal(typeof relPattern, "string");
  assert.ok(relPattern.length > 0, "Resource path must be non-empty");
  assert.ok(!path.isAbsolute(relPattern), `Expected relative path, got: ${relPattern}`);

  if (relPattern.includes("*")) {
    const dirPart = relPattern.split("*")[0].replace(/\/+$/, "");
    const absDir = path.join(ROOT_DIR, dirPart);
    assert.ok(fs.existsSync(absDir), `Missing directory for wildcard resource: ${relPattern}`);
    const entries = fs.readdirSync(absDir);
    assert.ok(entries.length > 0, `Wildcard resource directory is empty: ${relPattern}`);
    return;
  }

  const absPath = path.join(ROOT_DIR, relPattern);
  assert.ok(fs.existsSync(absPath), `Missing manifest-referenced file: ${relPattern}`);
  const stat = fs.statSync(absPath);
  assert.ok(stat.isFile() && stat.size > 0, `Manifest file is empty or not a file: ${relPattern}`);
}

test("manifest.json is valid MV3 with minimal permissions and required metadata", () => {
  const manifest = loadManifest();

  assert.equal(manifest.manifest_version, 3);
  assert.equal(typeof manifest.name, "string");
  assert.ok(manifest.name.length > 0 && manifest.name.length <= 75);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(["1.0.0", "1.1.0"].includes(manifest.version) || /^\d+\.\d+\.\d+$/.test(manifest.version));

  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.length > 0 && manifest.description.length <= 132);

  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.ok(Array.isArray(manifest.host_permissions));
  assert.ok(manifest.host_permissions.includes("https://www.youtube.com/*"));

  const csp = manifest.content_security_policy?.extension_pages;
  assert.equal(typeof csp, "string");
  assert.ok(csp.includes("'self'"));
  assert.ok(csp.includes("'wasm-unsafe-eval'"));
});

test("all icons, action popup, content_scripts, and web_accessible_resources exist on disk", () => {
  const manifest = loadManifest();

  assert.ok(manifest.icons && typeof manifest.icons === "object");
  for (const size of ["16", "48", "128"]) {
    assert.ok(manifest.icons[size], `Missing icons[${size}]`);
    assertPathOrGlobExists(manifest.icons[size]);
  }

  assert.ok(manifest.action && typeof manifest.action === "object");
  assertPathOrGlobExists(manifest.action.default_popup);
  if (manifest.action.default_icon) {
    for (const iconPath of Object.values(manifest.action.default_icon)) {
      assertPathOrGlobExists(iconPath);
    }
  }

  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length >= 1);
  for (const cs of manifest.content_scripts) {
    assert.ok(Array.isArray(cs.matches) && cs.matches.includes("https://www.youtube.com/*"));
    for (const jsPath of cs.js || []) {
      assertPathOrGlobExists(jsPath);
    }
    for (const cssPath of cs.css || []) {
      assertPathOrGlobExists(cssPath);
    }
  }

  assert.ok(Array.isArray(manifest.web_accessible_resources) && manifest.web_accessible_resources.length >= 1);
  for (const war of manifest.web_accessible_resources) {
    for (const resPath of war.resources || []) {
      assertPathOrGlobExists(resPath);
    }
  }
});
