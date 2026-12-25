import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installMockBrowserEnv, type MockWindowEnv } from '../test/browserEnv';
import {
  DEFAULT_UNLOCK_ROUTE_OPTIONS,
  DEFAULT_UNLOCK_ROUTE_STORAGE_KEY,
  readDefaultUnlockRoute,
  resolveDefaultUnlockRoute,
} from './defaultUnlockRoute';
import { ROUTES } from './routes';

describe('defaultUnlockRoute', () => {
  let env: MockWindowEnv;

  beforeEach(() => {
    env = installMockBrowserEnv();
  });

  afterEach(() => {
    env.restore();
  });

  it('exposes the expected navigation options with editor as default fallback', () => {
    expect(DEFAULT_UNLOCK_ROUTE_OPTIONS.map((option) => option.value)).toEqual([
      ROUTES.editor,
      ROUTES.entries,
      ROUTES.emotionbook,
    ]);
    expect(resolveDefaultUnlockRoute(undefined)).toBe(ROUTES.editor);
    expect(resolveDefaultUnlockRoute(null)).toBe(ROUTES.editor);
    expect(resolveDefaultUnlockRoute('')).toBe(ROUTES.editor);
    expect(resolveDefaultUnlockRoute('/unknown')).toBe(ROUTES.editor);
    expect(resolveDefaultUnlockRoute(ROUTES.viewer)).toBe(ROUTES.editor);
    expect(resolveDefaultUnlockRoute(ROUTES.login)).toBe(ROUTES.editor);
  });

  it('accepts valid route values', () => {
    expect(resolveDefaultUnlockRoute(ROUTES.editor)).toBe(ROUTES.editor);
    expect(resolveDefaultUnlockRoute(ROUTES.entries)).toBe(ROUTES.entries);
    expect(resolveDefaultUnlockRoute(ROUTES.emotionbook)).toBe(ROUTES.emotionbook);
  });

  it('reads per-device value from localStorage and falls back on missing or invalid values', () => {
    expect(readDefaultUnlockRoute()).toBe(ROUTES.editor);

    env.localStorage.setItem(DEFAULT_UNLOCK_ROUTE_STORAGE_KEY, ROUTES.emotionbook);
    expect(readDefaultUnlockRoute()).toBe(ROUTES.emotionbook);

    env.localStorage.setItem(DEFAULT_UNLOCK_ROUTE_STORAGE_KEY, ROUTES.entries);
    expect(readDefaultUnlockRoute()).toBe(ROUTES.entries);

    env.localStorage.setItem(DEFAULT_UNLOCK_ROUTE_STORAGE_KEY, '/settings');
    expect(readDefaultUnlockRoute()).toBe(ROUTES.editor);
  });
});
