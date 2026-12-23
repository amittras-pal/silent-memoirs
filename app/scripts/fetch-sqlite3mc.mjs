import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

export const VERSION = '2.8.0';
export const SQLITE = '3.54.1';
export const ZIP_NAME = 'sqlite3mc-2.8.0-sqlite-3.54.1-wasm-simd128.zip';
export const ZIP_SHA256 =
  '8a117eed799120ca96e28ae6c5a906d9d12a08261affddbea48513b13e8d0754';
export const FILES = {
  'sqlite3.mjs':
    '4eef14ec482818b6261e9df2641cddc8b3e63936df7e59e1fa607e2fe24a7381',
  'sqlite3.wasm':
    'b7c074ce8d2f2ae756793defa3efd3887c961d95f997c8e68d2bcfb3506efd32',
};

const RELEASE_BASE_URL = `https://github.com/utelle/SQLite3MultipleCiphers/releases/download/v${VERSION}`;
const SHA256SUMS_NAME = `sqlite3mc-${VERSION}-SHA256SUMS`;
const ZIP_ENTRY_PREFIX = 'sqlite3mc-wasm-3540100-simd128/jswasm/';

const __filename = fileURLToPath(import.meta.url);
const APP_ROOT = path.resolve(path.dirname(__filename), '..');
const OUT_DIR = path.join(APP_ROOT, 'public', 'vendor', 'sqlite3mc', VERSION);

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function parseSha256Sums(text) {
  const checksums = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(?:\.\/)?(.+)$/.exec(line);
    if (!match) continue;
    checksums.set(match[2], match[1].toLowerCase());
  }
  return checksums;
}

export function verifyZipHashes(
  zipBytes,
  sha256SumsText,
  { zipName = ZIP_NAME, expectedZipSha256 = ZIP_SHA256 } = {},
) {
  const expected = expectedZipSha256.toLowerCase();
  const actual = sha256Hex(zipBytes);
  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for ${zipName}: expected pinned ${expected}, got ${actual}`,
    );
  }

  const checksums = parseSha256Sums(sha256SumsText);
  const fromSums = checksums.get(zipName);
  if (!fromSums) {
    throw new Error(
      `Entry "${zipName}" not found in ${SHA256SUMS_NAME}`,
    );
  }
  if (fromSums !== expected || fromSums !== actual) {
    throw new Error(
      `SHA-256 mismatch between ${SHA256SUMS_NAME} (${fromSums}) and ${zipName} (pinned ${expected}, actual ${actual})`,
    );
  }
}

export function extractAndVerifyFiles(
  zipBytes,
  { entryPrefix = ZIP_ENTRY_PREFIX, expectedFiles = FILES } = {},
) {
  const wantedEntries = new Set(
    Object.keys(expectedFiles).map((name) => `${entryPrefix}${name}`),
  );
  const extracted = unzipSync(zipBytes, {
    filter: (file) => wantedEntries.has(file.name),
  });

  const verified = {};
  for (const [fileName, expectedHash] of Object.entries(expectedFiles)) {
    const entryName = `${entryPrefix}${fileName}`;
    const bytes = extracted[entryName];
    if (!bytes) {
      throw new Error(
        `Missing archive entry "${entryName}" in ${ZIP_NAME}`,
      );
    }
    const expected = expectedHash.toLowerCase();
    const actual = sha256Hex(bytes);
    if (actual !== expected) {
      throw new Error(
        `SHA-256 mismatch for extracted ${fileName} (${entryName}): expected ${expected}, got ${actual}`,
      );
    }
    verified[fileName] = bytes;
  }
  return verified;
}

async function isCacheValid(dir) {
  for (const [fileName, expectedHash] of Object.entries(FILES)) {
    const filePath = path.join(dir, fileName);
    let bytes;
    try {
      bytes = await readFile(filePath);
    } catch {
      return false;
    }
    if (sha256Hex(bytes) !== expectedHash.toLowerCase()) {
      console.warn(
        `[vendor:sqlite3mc] Cached ${fileName} failed SHA-256 verification; re-downloading.`,
      );
      return false;
    }
  }
  return true;
}

const DOWNLOAD_TIMEOUT_MS = 30_000;

async function download(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to download ${url}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  return response;
}

async function writeVerifiedFiles(dir, verifiedFiles) {
  await mkdir(dir, { recursive: true });
  const staged = [];
  const committed = [];
  const stamp = `${process.pid}.${Date.now()}`;
  try {
    for (const [fileName, bytes] of Object.entries(verifiedFiles)) {
      const targetPath = path.join(dir, fileName);
      const tempPath = path.join(dir, `.${fileName}.${stamp}.tmp`);
      const backupPath = path.join(dir, `.${fileName}.${stamp}.bak`);
      await writeFile(tempPath, bytes);
      staged.push({ tempPath, targetPath, backupPath });
    }
    for (const entry of staged) {
      let hadExisting = false;
      try {
        await rename(entry.targetPath, entry.backupPath);
        hadExisting = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          throw err;
        }
      }
      try {
        await rename(entry.tempPath, entry.targetPath);
        committed.push({ ...entry, hadExisting });
      } catch (err) {
        if (hadExisting) {
          await rename(entry.backupPath, entry.targetPath).catch(() => {});
        }
        throw err;
      }
    }
    await Promise.all(
      committed
        .filter((entry) => entry.hadExisting)
        .map(({ backupPath }) => rm(backupPath, { force: true })),
    );
  } catch (err) {
    for (let i = committed.length - 1; i >= 0; i--) {
      const entry = committed[i];
      if (entry.hadExisting) {
        await rename(entry.backupPath, entry.targetPath).catch(() => {});
      } else {
        await rm(entry.targetPath, { force: true }).catch(() => {});
      }
    }
    await Promise.all(
      staged.map(({ tempPath }) => rm(tempPath, { force: true })),
    );
    throw err;
  }
}

export async function main() {
  if (await isCacheValid(OUT_DIR)) {
    console.log(
      `[vendor:sqlite3mc] Verified existing sqlite3mc v${VERSION} (${SQLITE}) assets in ${path.relative(APP_ROOT, OUT_DIR)}`,
    );
    return;
  }

  const zipUrl = `${RELEASE_BASE_URL}/${ZIP_NAME}`;
  const sumsUrl = `${RELEASE_BASE_URL}/${SHA256SUMS_NAME}`;
  console.log(`[vendor:sqlite3mc] Downloading ${ZIP_NAME} and ${SHA256SUMS_NAME}...`);

  const [zipRes, sumsRes] = await Promise.all([download(zipUrl), download(sumsUrl)]);
  const [zipBuffer, sumsText] = await Promise.all([
    zipRes.arrayBuffer(),
    sumsRes.text(),
  ]);
  const zipBytes = new Uint8Array(zipBuffer);

  verifyZipHashes(zipBytes, sumsText);
  const verifiedFiles = extractAndVerifyFiles(zipBytes);
  await writeVerifiedFiles(OUT_DIR, verifiedFiles);

  console.log(
    `[vendor:sqlite3mc] Verified and wrote ${Object.keys(verifiedFiles).join(', ')} to ${path.relative(APP_ROOT, OUT_DIR)}`,
  );
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isEntrypoint) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[vendor:sqlite3mc] ERROR: ${message}`);
    process.exit(1);
  });
}
