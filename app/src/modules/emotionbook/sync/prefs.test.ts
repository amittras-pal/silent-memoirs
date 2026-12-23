import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMockBrowserEnv, type MockWindowEnv } from '../../../test/browserEnv';
import {
  clearPrefs,
  defaultPrefs,
  parsePrefs,
  prefsKey,
  readPrefs,
  subscribePrefs,
  writePrefs,
} from './prefs';

describe('prefs (WP-9)', () => {
  let env: MockWindowEnv;

  beforeEach(() => {
    env = installMockBrowserEnv();
  });

  afterEach(() => {
    env.restore();
  });

  it('returns defaults for missing, corrupt, or invalid values', () => {
    const pid = 'pid-prefs';
    expect(readPrefs(pid)).toEqual(defaultPrefs());

    env.localStorage.setItem(prefsKey(pid), '{bad');
    expect(readPrefs(pid)).toEqual(defaultPrefs());

    env.localStorage.setItem(
      prefsKey(pid),
      JSON.stringify({ v: 1, reminderDays: 99, syncOnOpen: true, enrollPromptDismissed: 'nope' })
    );
    expect(readPrefs(pid)).toEqual({
      v: 1,
      reminderDays: 3,
      syncOnOpen: true,
      enrollPromptDismissed: false,
    });

    env.localStorage.setItem(prefsKey(pid), JSON.stringify({ v: 2, reminderDays: 7 }));
    expect(readPrefs(pid)).toEqual(defaultPrefs());
    expect(parsePrefs(null)).toEqual(defaultPrefs());
    expect(parsePrefs('{invalid')).toEqual(defaultPrefs());
    expect(parsePrefs(JSON.stringify({ v: 1, reminderDays: 1, syncOnOpen: true }))).toEqual({
      v: 1,
      reminderDays: 1,
      syncOnOpen: true,
      enrollPromptDismissed: false,
    });
  });

  it('writes valid patches, clears prefs, and notifies subscribers', () => {
    const pid = 'pid-prefs-2';
    const cb = vi.fn();
    const unsub = subscribePrefs(pid, cb);

    writePrefs(pid, { reminderDays: 7, syncOnOpen: true });
    expect(readPrefs(pid)).toEqual({
      v: 1,
      reminderDays: 7,
      syncOnOpen: true,
      enrollPromptDismissed: false,
    });
    expect(cb).toHaveBeenCalledTimes(1);

    // Invalid reminderDays is ignored while preserving previous value.
    writePrefs(pid, { reminderDays: 5 as 3, enrollPromptDismissed: true });
    expect(readPrefs(pid)).toEqual({
      v: 1,
      reminderDays: 7,
      syncOnOpen: true,
      enrollPromptDismissed: true,
    });

    env.windowTarget.dispatchEvent(new StorageEvent('storage', { key: prefsKey(pid) }));
    env.windowTarget.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }));
    expect(cb).toHaveBeenCalledTimes(3);

    clearPrefs(pid);
    expect(readPrefs(pid)).toEqual(defaultPrefs());
    unsub();
    writePrefs(pid, { syncOnOpen: true });
    expect(cb).toHaveBeenCalledTimes(4);
  });
});
