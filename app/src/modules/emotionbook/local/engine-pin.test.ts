import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  extractAndVerifyFiles,
  FILES,
  parseSha256Sums,
  sha256Hex,
  VERSION,
  verifyZipHashes,
  ZIP_NAME,
  ZIP_SHA256,
} from '../../../../scripts/fetch-sqlite3mc.mjs';
import { EB_LOCAL_STORE_ENABLED, SQLITE3MC_BASE, SQLITE3MC_VERSION } from './engine-pin';

const __filename = fileURLToPath(import.meta.url);
const APP_ROOT = path.resolve(path.dirname(__filename), '..', '..', '..', '..');
const VENDOR_DIR = path.join(APP_ROOT, 'public', 'vendor', 'sqlite3mc', VERSION);

describe('engine-pin and fetch-sqlite3mc (WP-1)', () => {
  it('matches the vendoring script VERSION and computes BASE_URL path', () => {
    expect(SQLITE3MC_VERSION).toBe(VERSION);
    expect(SQLITE3MC_BASE).toBe(`${import.meta.env.BASE_URL}vendor/sqlite3mc/${VERSION}/`);
    expect(typeof EB_LOCAL_STORE_ENABLED).toBe('boolean');
  });

  it('parses SHA256SUMS entries including binary markers and ./ prefixes', () => {
    const hashA = 'a'.repeat(64);
    const hashB = 'B'.repeat(64);
    const text = [
      '',
      `${hashA}  ${ZIP_NAME}`,
      `${hashB} *./other-file.zip`,
      'not a valid checksum line',
    ].join('\r\n');

    const parsed = parseSha256Sums(text);
    expect(parsed.get(ZIP_NAME)).toBe(hashA);
    expect(parsed.get('other-file.zip')).toBe(hashB.toLowerCase());
    expect(parsed.size).toBe(2);
  });

  it('verifies matching zip hash against both pinned hash and SHA256SUMS', () => {
    const payload = new TextEncoder().encode('sqlite3mc-zip-content');
    const hash = sha256Hex(payload);
    const sums = `${hash}  ${ZIP_NAME}\n`;

    expect(() =>
      verifyZipHashes(payload, sums, {
        zipName: ZIP_NAME,
        expectedZipSha256: hash,
      })
    ).not.toThrow();

    expect(() =>
      verifyZipHashes(new TextEncoder().encode('tampered'), sums, {
        zipName: ZIP_NAME,
        expectedZipSha256: hash,
      })
    ).toThrow(/SHA-256 mismatch/);

    expect(() =>
      verifyZipHashes(payload, `${'0'.repeat(64)}  ${ZIP_NAME}\n`, {
        zipName: ZIP_NAME,
        expectedZipSha256: hash,
      })
    ).toThrow(/SHA-256 mismatch/);

    expect(() =>
      verifyZipHashes(payload, `${hash}  different.zip\n`, {
        zipName: ZIP_NAME,
        expectedZipSha256: hash,
      })
    ).toThrow(/not found/);

    expect(ZIP_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('extracts and verifies archive entries and rejects tampering or missing files', () => {
    const mjsBytes = new TextEncoder().encode('export default function(){}');
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const prefix = 'test/jswasm/';
    const expectedFiles = {
      'sqlite3.mjs': sha256Hex(mjsBytes),
      'sqlite3.wasm': sha256Hex(wasmBytes),
    };

    const validZip = zipSync({
      [`${prefix}sqlite3.mjs`]: mjsBytes,
      [`${prefix}sqlite3.wasm`]: wasmBytes,
      [`${prefix}ignored.txt`]: new TextEncoder().encode('ignore me'),
    });

    const extracted = extractAndVerifyFiles(validZip, {
      entryPrefix: prefix,
      expectedFiles,
    });
    expect(Object.keys(extracted).sort()).toEqual(['sqlite3.mjs', 'sqlite3.wasm']);
    expect(extracted['sqlite3.mjs']).toEqual(mjsBytes);
    expect(extracted['sqlite3.wasm']).toEqual(wasmBytes);

    const missingZip = zipSync({
      [`${prefix}sqlite3.mjs`]: mjsBytes,
    });
    expect(() =>
      extractAndVerifyFiles(missingZip, { entryPrefix: prefix, expectedFiles })
    ).toThrow(/Missing archive entry/);

    const tamperedZip = zipSync({
      [`${prefix}sqlite3.mjs`]: new TextEncoder().encode('tampered'),
      [`${prefix}sqlite3.wasm`]: wasmBytes,
    });
    expect(() =>
      extractAndVerifyFiles(tamperedZip, { entryPrefix: prefix, expectedFiles })
    ).toThrow(/SHA-256 mismatch/);
  });

  it('has valid pinned vendored sqlite3mc artifacts on disk', () => {
    for (const [fileName, expectedHash] of Object.entries(FILES)) {
      const bytes = new Uint8Array(readFileSync(path.join(VENDOR_DIR, fileName)));
      expect(sha256Hex(bytes)).toBe(expectedHash.toLowerCase());
    }
  });
});
