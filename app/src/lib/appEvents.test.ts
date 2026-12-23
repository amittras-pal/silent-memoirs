import { describe, expect, it } from 'vitest';
import { installMockBrowserEnv } from '../test/browserEnv';
import { APP_LOGOUT_EVENT, emitAppEvent, VAULT_LOCKED_EVENT } from './appEvents';

describe('appEvents (WP-2)', () => {
  it('safely no-ops when window is undefined', () => {
    expect(() => emitAppEvent(VAULT_LOCKED_EVENT)).not.toThrow();
    expect(() => emitAppEvent(APP_LOGOUT_EVENT)).not.toThrow();
  });

  it('dispatches lifecycle events on window when present', () => {
    const env = installMockBrowserEnv();
    try {
      const received: string[] = [];
      env.windowTarget.addEventListener(VAULT_LOCKED_EVENT, () => received.push(VAULT_LOCKED_EVENT));
      env.windowTarget.addEventListener(APP_LOGOUT_EVENT, () => received.push(APP_LOGOUT_EVENT));

      emitAppEvent(VAULT_LOCKED_EVENT);
      emitAppEvent(APP_LOGOUT_EVENT);

      expect(received).toEqual([VAULT_LOCKED_EVENT, APP_LOGOUT_EVENT]);
    } finally {
      env.restore();
    }
  });
});
