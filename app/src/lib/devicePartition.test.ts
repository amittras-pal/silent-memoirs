import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { computeAccountHash, computePartitionId } from './devicePartition';

function nodeSha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('devicePartition (WP-2)', () => {
  it('computes 32-char partition ID matching SHA-256("sm/v1|" + sub + "|" + trimmedPubKey)', async () => {
    const sub = 'google-sub-12345';
    const pubKey = '  age1examplepublickeyxyz  ';
    const expected = nodeSha256(`sm/v1|${sub}|${pubKey.trim()}`).slice(0, 32);

    const pid = await computePartitionId(sub, pubKey);
    expect(pid).toBe(expected);
    expect(pid).toHaveLength(32);
    expect(await computePartitionId(sub, pubKey.trim())).toBe(pid);
  });

  it('isolates different accounts and different vaults', async () => {
    const pidA1 = await computePartitionId('sub-A', 'age1vault1');
    const pidB1 = await computePartitionId('sub-B', 'age1vault1');
    const pidA2 = await computePartitionId('sub-A', 'age1vault2');

    expect(pidA1).not.toBe(pidB1);
    expect(pidA1).not.toBe(pidA2);
    expect(pidB1).not.toBe(pidA2);
  });

  it('computes full 64-char accountHash matching SHA-256("sm/account|" + sub)', async () => {
    const sub = 'google-sub-12345';
    const expected = nodeSha256(`sm/account|${sub}`);
    const hash = await computeAccountHash(sub);
    expect(hash).toBe(expected);
    expect(hash).toHaveLength(64);
    expect(await computeAccountHash('google-sub-other')).not.toBe(hash);
  });
});
