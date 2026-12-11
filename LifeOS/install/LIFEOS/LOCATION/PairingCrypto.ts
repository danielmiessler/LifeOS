const SEAT_PAYLOAD_PREFIX = "seat-aesgcm-v1.";
const text = new TextEncoder();

async function pairingKey(code: string, salt: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", text.encode(code), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: text.encode("LifeOS Seat pairing link v1") },
    material, { name: "AES-GCM", length: 256 }, false, [usage],
  );
}

const encode = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const decode = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

export async function encryptSeatPairing(code: string, link: string, expiresAt: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await pairingKey(code, iv, "encrypt");
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: text.encode(expiresAt) }, key, text.encode(link));
  return `${SEAT_PAYLOAD_PREFIX}${encode(iv)}.${encode(new Uint8Array(encrypted))}`;
}

export const encryptedSeatPairing = (value: string): boolean => value.startsWith(SEAT_PAYLOAD_PREFIX);

export async function decryptSeatPairing(code: string, payload: string, expiresAt: string): Promise<string | null> {
  const parts = payload.slice(SEAT_PAYLOAD_PREFIX.length).split(".");
  if (parts.length !== 2) return null;
  try {
    const iv = decode(parts[0]!);
    if (iv.length !== 12) return null;
    const key = await pairingKey(code, iv, "decrypt");
    const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: text.encode(expiresAt) }, key, decode(parts[1]!));
    const link = new TextDecoder().decode(clear);
    return link.startsWith("seat://setup?") ? link : null;
  } catch { return null; }
}
