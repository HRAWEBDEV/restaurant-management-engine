import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";

const encryptionAlgorithm = "aes-256-gcm";
const hmacAlgorithm = "sha256";
const ivLengthBytes = 12;
const secretPrefix = "whsec_";

/**
 * Fails fast like src/db/connect.ts does for DATABASE_URL: the webhook
 * secrets cannot be encrypted or signed without the key, so a missing or
 * malformed key must stop the process, not silently disable delivery.
 */
function getWebhookEncryptionKey(): Buffer {
  const encoded = process.env.WEBHOOK_ENCRYPTION_KEY;
  if (!encoded) {
    throw new Error("WEBHOOK_ENCRYPTION_KEY is not defined");
  }
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) {
    throw new Error(
      "WEBHOOK_ENCRYPTION_KEY must be base64-encoded and decode to 32 bytes",
    );
  }
  return key;
}

/**
 * Generates a fresh webhook signing secret. The plaintext is shown to the
 * subscriber's manager exactly once, on create; rotation arrives with
 * Phase 9.
 */
function generateWebhookSecret(): string {
  return `${secretPrefix}${randomBytes(24).toString("base64url")}`;
}

/**
 * AES-256-GCM encryption for at-rest storage. Returns
 * `iv:authTag:ciphertext` as base64 segments; the worker needs the
 * plaintext to sign outbound deliveries, so the secret is encrypted, not
 * hashed — hashing only works for verifying inbound secrets.
 */
function encryptWebhookSecret(plaintext: string): string {
  const key = getWebhookEncryptionKey();
  const iv = randomBytes(ivLengthBytes);
  const cipher = createCipheriv(encryptionAlgorithm, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);

  return [
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

/** Recovers the plaintext signing secret from its stored ciphertext. */
function decryptWebhookSecret(encrypted: string): string {
  const [ivPart, authTagPart, ciphertextPart] = encrypted.split(":");
  if (!ivPart || !authTagPart || !ciphertextPart) {
    throw new Error("webhook secret ciphertext is malformed");
  }

  const key = getWebhookEncryptionKey();
  const decipher = createDecipheriv(
    encryptionAlgorithm,
    key,
    Buffer.from(ivPart, "base64"),
  );
  decipher.setAuthTag(Buffer.from(authTagPart, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, "base64")),
    decipher.final(),
  ]);

  return plaintext.toString("utf8");
}

/**
 * Signs an outbound delivery: `t=<unix ts>,v1=<hex hmac-sha256>` computed
 * over `timestamp.body`. Consumers verify by recomputing the HMAC over the
 * raw body with the shared secret and comparing against `v1` (constant
 * time), rejecting stale timestamps.
 */
function signWebhookPayload(
  secret: string,
  body: string,
  timestamp: number = Date.now(),
): string {
  const hmac = createHmac(hmacAlgorithm, secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");

  return `t=${timestamp},v1=${hmac}`;
}

/**
 * Verifies a delivery signature against a body — the receiving side's
 * counterpart of `signWebhookPayload`, exposed so consumers (and tests) can
 * check exactly what the worker sends.
 */
function verifyWebhookPayloadSignature(
  secret: string,
  body: string,
  signature: string,
): boolean {
  const timestampMatch = /^t=(\d+),v1=([0-9a-f]+)$/.exec(signature);
  if (!timestampMatch) return false;
  const timestamp = Number(timestampMatch[1]);
  const expected = signWebhookPayload(secret, body, timestamp);

  return expected === signature;
}

export {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
  signWebhookPayload,
  verifyWebhookPayloadSignature,
};
