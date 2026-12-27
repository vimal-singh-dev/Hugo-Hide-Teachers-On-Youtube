import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const RUNTIME_FILES = [
  "manifest.json",
  "content.js",
  "content.css",
  "popup.html",
  "popup.js",
  "popup.css",
  "segmenter.html",
  "segmenter.js",
  "shared/mask-utils.js",
  "shared/lecture-utils.js",
  "icons/icon16.png",
  "icons/icon48.png",
  "icons/icon128.png",
];

const RUNTIME_DIRS = ["lib"];

const FORBIDDEN_PREFIXES = [
  "tests/",
  "scripts/",
  "dist/",
  ".git/",
  ".vscode/",
  ".idea/",
  "node_modules/",
];

const FORBIDDEN_FILES = new Set([
  "PRIVACY.md",
  "STORE_LISTING.md",
  "README.md",
  "LICENSE",
  ".gitignore",
]);

// Standard IEEE 802.3 CRC32 lookup table
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function walkDirFiles(relDir) {
  const absDir = path.join(ROOT_DIR, relDir);
  if (!fs.existsSync(absDir)) {
    throw new Error(`Missing runtime directory: ${relDir}`);
  }
  const results = [];
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === "Thumbs.db" || entry.name === "__pycache__") {
      continue;
    }
    const relPath = `${relDir}/${entry.name}`.replace(/\\/g, "/");
    if (entry.isDirectory()) {
      results.push(...walkDirFiles(relPath));
    } else if (entry.isFile()) {
      results.push(relPath);
    }
  }
  return results;
}

function collectRuntimeFiles() {
  const files = [];
  for (const rel of RUNTIME_FILES) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Missing required runtime file: ${rel}`);
    }
    files.push(rel.replace(/\\/g, "/"));
  }
  for (const dir of RUNTIME_DIRS) {
    files.push(...walkDirFiles(dir));
  }
  const unique = Array.from(new Set(files)).sort();
  return unique;
}

function buildZipBuffer(entries) {
  // Fixed deterministic DOS timestamp (2026-01-01 00:00:00)
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const utf8Flag = 0x0800;

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawCrc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? compressed : data;

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(utf8Flag, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(rawCrc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payload);

    // Central Directory Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(utf8Flag, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(rawCrc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42); // relative offset

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function readPngDimensions(absPath) {
  const buf = fs.readFileSync(absPath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error(`Invalid PNG signature: ${absPath}`);
  }
  const chunkType = buf.subarray(12, 16).toString("ascii");
  if (chunkType !== "IHDR") {
    throw new Error(`Missing PNG IHDR chunk: ${absPath}`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function validateManifestAndAssets() {
  const manifestPath = path.join(ROOT_DIR, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version || "")) {
    throw new Error(`Invalid manifest.version: ${manifest.version}`);
  }
  if (typeof manifest.description !== "string" || manifest.description.length === 0 || manifest.description.length > 132) {
    throw new Error(`Manifest description must be 1..132 chars, got ${manifest.description?.length}`);
  }
  if (!Array.isArray(manifest.permissions) || manifest.permissions.length !== 1 || manifest.permissions[0] !== "storage") {
    throw new Error(`Expected minimal permissions ["storage"], got ${JSON.stringify(manifest.permissions)}`);
  }
  if (!Array.isArray(manifest.host_permissions) || !manifest.host_permissions.includes("https://www.youtube.com/*")) {
    throw new Error("Missing host_permission https://www.youtube.com/*");
  }

  for (const size of ["16", "48", "128"]) {
    const iconRel = manifest.icons?.[size];
    if (!iconRel) throw new Error(`Missing manifest.icons[${size}]`);
    const dims = readPngDimensions(path.join(ROOT_DIR, iconRel));
    const expected = Number(size);
    if (dims.width !== expected || dims.height !== expected) {
      throw new Error(`Icon ${iconRel} has dimensions ${dims.width}x${dims.height}, expected ${expected}x${expected}`);
    }
  }

  return manifest;
}

function verifyZipArchive(zipPath, expectedFiles) {
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22) {
    throw new Error("ZIP archive too small");
  }

  // Locate EOCD
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Missing ZIP End of Central Directory record");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Corrupt ZIP Central Directory bounds");
  }

  const found = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header at ${cursor}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid Local File Header for ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const payload = buf.subarray(dataStart, dataStart + compSize);
    const decoded = method === 8 ? zlib.inflateRawSync(payload) : payload;
    if (decoded.length !== uncompSize) {
      throw new Error(`Size mismatch for ${name}: got ${decoded.length}, expected ${uncompSize}`);
    }
    if (crc32(decoded) !== expectedCrc) {
      throw new Error(`CRC32 mismatch for ${name}`);
    }

    for (const prefix of FORBIDDEN_PREFIXES) {
      if (name.startsWith(prefix)) {
        throw new Error(`Forbidden path inside archive: ${name}`);
      }
    }
    if (FORBIDDEN_FILES.has(name)) {
      throw new Error(`Forbidden non-runtime file inside archive: ${name}`);
    }

    found.push(name);
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  const foundSet = new Set(found);
  for (const exp of expectedFiles) {
    if (!foundSet.has(exp)) {
      throw new Error(`Missing expected runtime file in archive: ${exp}`);
    }
  }
  if (found.length !== expectedFiles.length) {
    throw new Error(`Archive file count ${found.length} != expected ${expectedFiles.length}`);
  }

  return found;
}

function main() {
  const verifyMode = process.argv.includes("--verify");
  const manifest = validateManifestAndAssets();
  const relFiles = collectRuntimeFiles();

  const entries = relFiles.map((rel) => ({
    name: rel,
    data: fs.readFileSync(path.join(ROOT_DIR, rel)),
  }));

  const zipBuf = buildZipBuffer(entries);
  const distDir = path.join(ROOT_DIR, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const zipName = `hugo-extension-v${manifest.version}.zip`;
  const zipPath = path.join(distDir, zipName);
  fs.writeFileSync(zipPath, zipBuf);

  if (verifyMode) {
    verifyZipArchive(zipPath, relFiles);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        verified: verifyMode,
        version: manifest.version,
        archive: `dist/${zipName}`,
        fileCount: relFiles.length,
        bytes: zipBuf.length,
      },
      null,
      2
    )
  );
}

main();
