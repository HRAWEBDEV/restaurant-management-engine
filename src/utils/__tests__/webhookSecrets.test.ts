import { describe, expect, it } from "bun:test";
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
  signWebhookPayload,
  verifyWebhookPayloadSignature,
} from "../webhookSecrets";

describe("webhook secret encryption", () => {
  it("round-trips a secret through AES-256-GCM", () => {
    const secret = generateWebhookSecret();

    const encrypted = encryptWebhookSecret(secret);

    expect(encrypted).not.toContain(secret);
    expect(decryptWebhookSecret(encrypted)).toBe(secret);
  });

  it("produces a distinct ciphertext per call and rejects tampering", () => {
    const secret = generateWebhookSecret();

    const first = encryptWebhookSecret(secret);
    const second = encryptWebhookSecret(secret);
    expect(first).not.toBe(second);

    const segments = first.split(":") as [string, string, string];
    const flipped = `${segments[0]}:${segments[1]}:${segments[2].slice(0, -2)}zz`;
    expect(() => decryptWebhookSecret(flipped)).toThrow();
  });

  it("generates prefixed secrets", () => {
    expect(generateWebhookSecret()).toMatch(/^whsec_[A-Za-z0-9_-]+$/);
  });
});

describe("webhook delivery signature", () => {
  const secret = generateWebhookSecret();
  const body = JSON.stringify({
    id: 42,
    type: "catalog.category.created",
    workspaceId: "00000000-0000-4000-8000-000000000002",
    occurredAt: "2026-12-09T00:00:00.000Z",
    payload: { categoryId: "cat" },
  });

  it("verifies its own signature over timestamp.body", () => {
    const signature = signWebhookPayload(secret, body, 1_764_000_000_000);

    expect(signature).toMatch(/^t=1764000000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookPayloadSignature(secret, body, signature)).toBe(true);
  });

  it("rejects a tampered body, a wrong secret, and a malformed header", () => {
    const signature = signWebhookPayload(secret, body);

    expect(
      verifyWebhookPayloadSignature(secret, `${body} `, signature),
    ).toBe(false);
    expect(
      verifyWebhookPayloadSignature(generateWebhookSecret(), body, signature),
    ).toBe(false);
    expect(verifyWebhookPayloadSignature(secret, body, "v1=deadbeef")).toBe(
      false,
    );
  });
});
