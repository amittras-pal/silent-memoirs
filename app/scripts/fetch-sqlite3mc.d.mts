export const VERSION: string;
export const SQLITE: string;
export const ZIP_NAME: string;
export const ZIP_SHA256: string;
export const FILES: Record<string, string>;
export function sha256Hex(bytes: Uint8Array): string;
export function parseSha256Sums(text: string): Map<string, string>;
export function verifyZipHashes(
  zipBytes: Uint8Array,
  sha256SumsText: string,
  opts?: { zipName?: string; expectedZipSha256?: string }
): void;
export function extractAndVerifyFiles(
  zipBytes: Uint8Array,
  opts?: { entryPrefix?: string; expectedFiles?: Record<string, string> }
): Record<string, Uint8Array>;
export function main(): Promise<void>;
