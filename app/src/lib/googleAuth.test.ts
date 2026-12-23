import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMockBrowserEnv, type MockWindowEnv } from '../test/browserEnv';
import {
  cacheGoogleUserProfile,
  clearCachedGoogleUserProfile,
  fetchGoogleUserProfile,
  GOOGLE_PROFILE_UPDATED_EVENT,
  GOOGLE_TOKEN_ISSUED_EVENT,
  GOOGLE_USER_PROFILE_STORAGE_KEY,
  loadCachedGoogleUserProfile,
  notifyGoogleTokenIssued,
} from './googleAuth';

describe('googleAuth (WP-2)', () => {
  let env: MockWindowEnv;

  beforeEach(() => {
    env = installMockBrowserEnv();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    env.restore();
  });

  it('fetches and normalizes Google user profile including sub', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ sub: '  sub-123  ', name: '  Ada  ', picture: '  https://example.com/a.png  ' }),
          { status: 200 }
        )
      )
    );

    const profile = await fetchGoogleUserProfile('tok');
    expect(profile).toEqual({
      sub: 'sub-123',
      name: 'Ada',
      picture: 'https://example.com/a.png',
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })));
    await expect(fetchGoogleUserProfile('tok')).rejects.toThrow(/403/);
  });

  it('loads legacy cached profiles without sub as null and ignores corrupt JSON', () => {
    env.localStorage.setItem(
      GOOGLE_USER_PROFILE_STORAGE_KEY,
      JSON.stringify({ name: 'Legacy User', picture: 'https://example.com/p.png' })
    );
    expect(loadCachedGoogleUserProfile()).toEqual({
      sub: null,
      name: 'Legacy User',
      picture: 'https://example.com/p.png',
    });

    env.localStorage.setItem(GOOGLE_USER_PROFILE_STORAGE_KEY, '{bad json');
    expect(loadCachedGoogleUserProfile()).toBeNull();

    env.localStorage.setItem(GOOGLE_USER_PROFILE_STORAGE_KEY, JSON.stringify({ sub: '  ', name: '' }));
    expect(loadCachedGoogleUserProfile()).toEqual({
      sub: null,
      name: 'Google User',
      picture: null,
    });
  });

  it('caches/clears profile and emits profile and token events', () => {
    const profileEvents: unknown[] = [];
    const tokenEvents: unknown[] = [];

    env.windowTarget.addEventListener(GOOGLE_PROFILE_UPDATED_EVENT, (e) => {
      profileEvents.push((e as CustomEvent).detail);
    });
    env.windowTarget.addEventListener(GOOGLE_TOKEN_ISSUED_EVENT, (e) => {
      tokenEvents.push((e as CustomEvent).detail);
    });

    const profile = { sub: 'u1', name: 'User One', picture: null };
    cacheGoogleUserProfile(profile);
    expect(loadCachedGoogleUserProfile()).toEqual(profile);

    clearCachedGoogleUserProfile();
    expect(loadCachedGoogleUserProfile()).toBeNull();
    expect(profileEvents).toEqual([profile, null]);

    notifyGoogleTokenIssued(12345);
    expect(tokenEvents).toEqual([12345]);
  });
});
