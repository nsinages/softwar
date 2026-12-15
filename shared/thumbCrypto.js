// =============================================
// N Signage — end-to-end encrypted image thumbnails (Pi receiver → browser)
//
// Runs in the browser and in Node 20+ (WebCrypto only). The Pi side is
// thumbnail() in N-Signage/upload-receiver/receiver.py; both MUST stay in step.
//
// Why a separate encryption layer: Cloudflare terminates TLS at its edge and
// the tunnel delivers plain HTTP to 127.0.0.1 on the Pi, so HTTPS alone is NOT
// end-to-end — Cloudflare could read the image. Here the Pi encrypts every
// reply to a key only this browser can derive:
//
//   browser key   one-time P-256 key pair per display per page session (epk)
//   key           HKDF-SHA256(ECDH(epk, receiver key), salt = "nsignage-thumb-v1",
//                 info = "nsignage-thumb-v1|<deviceId>") → AES-256-GCM (non-extractable)
//   reply         iv (12 random bytes) ‖ ciphertext ‖ tag
//                 aad = "nsignage-thumb-v1|<deviceId>|<file name>|<image type>"
// The receiver public key comes from the website (pinned at first heartbeat,
// changes need the owner's confirmation), so only the real Pi can produce a
// reply that decrypts: the browser also authenticates the Pi.
// =============================================
import { b64uDecode, b64uEncode, sha256Hex, receiverFingerprint } from './e2eCrypto.js';

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();

export const THUMB_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp'];

export const thumbAad = (deviceId, name, mime) => enc.encode(`nsignage-thumb-v1|${deviceId}|${name}|${mime}`);

/** A one-time browser key for thumbnails of one display. → { epk, epkHash, pair, deviceId } */
export async function createThumbSession(deviceId) {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const epkRaw = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { epk: b64uEncode(epkRaw), epkHash: await sha256Hex(epkRaw), pair, deviceId };
}

/** AES-GCM key shared with the Pi whose receiver key is `receiverPublicKey` (checked against its fingerprint). */
export async function deriveThumbKey(session, receiverPublicKey, fingerprint) {
  const raw = b64uDecode(receiverPublicKey);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('invalid receiver key');
  if (fingerprint && (await receiverFingerprint(receiverPublicKey)) !== fingerprint) throw new Error('receiver key does not match its fingerprint');
  const piKey = await subtle().importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle().deriveBits({ name: 'ECDH', public: piKey }, session.pair.privateKey, 256);
  const hkdf = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('nsignage-thumb-v1'), info: enc.encode(`nsignage-thumb-v1|${session.deviceId}`) },
    hkdf, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
  );
}

/** Decrypt one reply → Uint8Array image bytes. Throws when tampered, for another file/display, or wrong type. */
export async function decryptThumb(key, { deviceId, name, mime, body }) {
  if (!THUMB_TYPES.includes(mime)) throw new Error('unexpected image type');
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  if (bytes.length < 12 + 16) throw new Error('reply too short');
  const plain = await subtle().decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: thumbAad(deviceId, name, mime), tagLength: 128 },
    key, bytes.subarray(12),
  );
  return new Uint8Array(plain);
}
