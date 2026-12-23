import { describe, expect, it } from 'vitest';
import { deriveDbKey } from './keys';

describe('deriveDbKey (WP-5)', () => {
  it('derives deterministic 32-byte keys scoped to secret, salt, and pid without mutating salt', async () => {
    const salt = new Uint8Array(32);
    for (let i = 0; i < salt.length; i++) salt[i] = i + 1;
    const saltCopy = salt.slice();

    const k1 = await deriveDbKey('AGE-SECRET-KEY-1TESTAAAA', salt, 'pid-one');
    const k2 = await deriveDbKey('AGE-SECRET-KEY-1TESTAAAA', salt, 'pid-one');
    const kDiffSecret = await deriveDbKey('AGE-SECRET-KEY-1TESTBBBB', salt, 'pid-one');
    const kDiffPid = await deriveDbKey('AGE-SECRET-KEY-1TESTAAAA', salt, 'pid-two');
    const altSalt = salt.slice();
    altSalt[0] ^= 0xff;
    const kDiffSalt = await deriveDbKey('AGE-SECRET-KEY-1TESTAAAA', altSalt, 'pid-one');

    expect(k1).toHaveLength(32);
    expect(k1).toEqual(k2);
    expect(k1).not.toEqual(kDiffSecret);
    expect(k1).not.toEqual(kDiffPid);
    expect(k1).not.toEqual(kDiffSalt);
    expect(salt).toEqual(saltCopy);
  });
});
