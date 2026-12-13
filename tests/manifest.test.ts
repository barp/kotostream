import { describe, expect, it } from 'vitest';
import { manifest } from '../src/manifest';

const EXPECTED_EXTENSION_ID = 'maogcjmogaddhefckgdibbapioiboajd';

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveChromeExtensionId(base64SpkiKey: string): Promise<string> {
  const der = base64ToBytes(base64SpkiKey);

  // Validate that the key is a well-formed DER-encoded RSA SubjectPublicKeyInfo public key
  const key = await crypto.subtle.importKey(
    'spki',
    der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  expect(key.type).toBe('public');

  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
  return Array.from(digest.subarray(0, 16))
    .map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 0x0f)))
    .join('');
}

describe('manifest extension ID pinning', () => {
  it('embeds a valid RSA public key that produces the pinned Chrome extension ID', async () => {
    expect(typeof manifest.key).toBe('string');
    expect(manifest.key).toBeTruthy();
    expect(manifest.key).not.toContain('BEGIN');
    expect(manifest.key).not.toMatch(/\s/);

    const id = await deriveChromeExtensionId(manifest.key!);
    expect(id).toMatch(/^[a-p]{32}$/);
    expect(id).toBe(EXPECTED_EXTENSION_ID);
  });
});
