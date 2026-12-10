/**
 * OPTIONAL symmetric end-to-end encryption (isomorphic: Web Crypto in the browser and in Node >= 20).
 *
 *  - Algorithm: AES-256-GCM. Ciphertext = encrypted bytes || 16-byte auth tag (Web Crypto layout).
 *  - Key: derived CLIENT-SIDE from a conversation passphrase with PBKDF2-SHA256 (250k iterations),
 *         salt = "csen503|" + conversationId. The passphrase / key never leave the client.
 *         Members share the passphrase out of band (prototype key distribution, NOT production
 *         key management). The key is created non-extractable.
 *  - IV: 12 fresh random bytes PER MESSAGE (a counter is not safe across devices); sent next to the ciphertext.
 *  - AAD: "conversationId|messageId|senderUsername" - binds the ciphertext to its context, so the server
 *         (or anyone) cannot replay it into another conversation, re-attribute it to another sender or reuse its id.
 */
import { b64enc, b64dec } from './protocols.js';

/**
 * Encryption is OPTIONAL. Nothing here runs (and nothing throws) until a passphrase is set, so a chat
 * without encryption works even where Web Crypto does not exist (a phone on plain http://).
 */
export const cryptoAvailable = () => !!globalThis.crypto?.subtle;
function subtleOrThrow() {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Encryption needs Web Crypto, which browsers only provide on https:// or localhost. Plain (unencrypted) chat still works.');
  return s;
}
const te = new TextEncoder(), td = new TextDecoder();

export async function deriveKey(passphrase, convId) {
  const subtle = subtleOrThrow();
  const base = await subtle.importKey('raw', te.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', iterations: 250000, salt: te.encode(`csen503|${convId}`) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const aad = (conv, id, sender) => te.encode(`${conv}|${id}|${sender}`);

/** @returns {{iv: string, ct: string}} base64 strings, ready for the wire */
export async function encrypt(key, plaintext, { conv, id, sender }) {
  const subtle = subtleOrThrow();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(conv, id, sender) }, key, te.encode(plaintext)));
  return { iv: b64enc(iv), ct: b64enc(ct) };
}

/** Throws if the ciphertext, IV, AAD context or key do not authenticate. */
export async function decrypt(key, { iv, ct }, { conv, id, sender }) {
  const subtle = subtleOrThrow();
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: b64dec(iv), additionalData: aad(conv, id, sender) }, key, b64dec(ct));
  return td.decode(pt);
}
