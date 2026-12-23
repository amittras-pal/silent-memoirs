export async function deriveDbKey(
  ageSecretKey: string,
  salt: Uint8Array,
  pid: string
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const secretBytes = enc.encode(ageSecretKey);
  try {
    const ikm = await crypto.subtle.importKey('raw', secretBytes, 'HKDF', false, ['deriveBits']);
    const saltBytes = new Uint8Array(salt);
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: saltBytes,
        info: enc.encode(`silent-memoirs/emotionbook-db/v1/${pid}`),
      },
      ikm,
      256
    );
    return new Uint8Array(bits);
  } finally {
    secretBytes.fill(0);
  }
}
