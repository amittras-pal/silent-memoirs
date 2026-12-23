async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function computePartitionId(sub: string, vaultPublicKey: string): Promise<string> {
  const hash = await sha256Hex(`sm/v1|${sub}|${vaultPublicKey.trim()}`);
  return hash.slice(0, 32);
}

export async function computeAccountHash(sub: string): Promise<string> {
  return sha256Hex(`sm/account|${sub}`);
}
