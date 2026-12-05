import crypto from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MAX_SIGNATURE_AGE_MS = 5 * 60 * 1000;

export function isValidDiscordSignature({
  rawBody,
  timestamp,
  signature,
  publicKeyHex,
  now = Date.now(),
}) {
  if (!rawBody || !timestamp || !signature || !/^[0-9a-fA-F]{64}$/.test(publicKeyHex ?? "")) {
    return false;
  }

  const timestampMs = Number(timestamp) * 1000;
  if (!Number.isFinite(timestampMs) || Math.abs(now - timestampMs) > MAX_SIGNATURE_AGE_MS) {
    return false;
  }

  if (!/^[0-9a-fA-F]{128}$/.test(signature)) {
    return false;
  }

  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });

    return crypto.verify(
      null,
      Buffer.from(`${timestamp}${rawBody}`, "utf8"),
      publicKey,
      Buffer.from(signature, "hex"),
    );
  } catch {
    return false;
  }
}

export function rawApiGatewayBody(event) {
  if (typeof event.body !== "string") return "";
  return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
}

export function requestHeader(event, name) {
  const key = Object.keys(event.headers ?? {}).find((header) => header.toLowerCase() === name.toLowerCase());
  return key ? event.headers[key] : undefined;
}
