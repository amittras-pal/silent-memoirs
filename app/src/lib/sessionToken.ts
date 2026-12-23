import type { GoogleDriveStorage } from './storage';

// Token lifetime is typically 60 mins. We target refreshing at 50 mins.
export const SESSION_REFRESH_TARGET_MS = 50 * 60 * 1000;

export async function ensureFreshGoogleToken(
  storage: GoogleDriveStorage,
  triggerRefresh: (silent: boolean) => Promise<string>
): Promise<void> {
  const raw =
    typeof localStorage !== 'undefined' ? localStorage.getItem('token_issued_at') : null;
  const issuedAt = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt >= SESSION_REFRESH_TARGET_MS) {
    const token = await triggerRefresh(true);
    storage.updateToken(token);
  }
}
