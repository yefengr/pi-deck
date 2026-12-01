import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import {
  DeckError,
  IDENTITY_FILE,
  IDENTITY_FORMAT,
  MAX_IDENTITY_BYTES,
} from "./store-types.js";
import { readPrivateFile, writePrivateFileAtomic } from "./store-files.js";
import {
  canonicalBase64Bytes,
  publicKeySchema,
  strictObject,
} from "./store-state.js";

export type IdentityRecord = {
  format: 1;
  deviceId: string;
  publicKey: string;
  privateKey: string;
  proof: string;
};

export type IdentityKeys = {
  privateKey: KeyObject;
  publicKey: KeyObject;
};

export type LoadedIdentity = IdentityKeys & {
  record: IdentityRecord;
};

const PROOF_DOMAIN = "pi-deck-identity-v1\n";

const canonicalBase64Schema = z
  .string()
  .refine((value) => (canonicalBase64Bytes(value)?.length ?? 0) > 0, "base64");

const proofSchema = z
  .string()
  .refine((value) => canonicalBase64Bytes(value)?.length === 64, "proof");

const identityRecordSchema = strictObject({
  format: z.literal(IDENTITY_FORMAT),
  deviceId: publicKeySchema,
  publicKey: canonicalBase64Schema,
  privateKey: canonicalBase64Schema,
  proof: proofSchema,
});

function identityProofPayload(record: Pick<IdentityRecord, "deviceId" | "publicKey">): Buffer {
  return Buffer.from(
    `${PROOF_DOMAIN}${JSON.stringify({
      format: IDENTITY_FORMAT,
      deviceId: record.deviceId,
      publicKey: record.publicKey,
    })}`,
    "utf8",
  );
}

export function verifyIdentityRecord(record: IdentityRecord): IdentityKeys {
  try {
    const privateBytes = canonicalBase64Bytes(record.privateKey);
    const publicBytes = canonicalBase64Bytes(record.publicKey);
    const proofBytes = canonicalBase64Bytes(record.proof);
    if (!privateBytes || !publicBytes || !proofBytes) throw new Error("missing_key_material");

    const privateKey = createPrivateKey({ key: privateBytes, format: "der", type: "pkcs8" });
    const publicKey = createPublicKey({ key: publicBytes, format: "der", type: "spki" });
    if (privateKey.asymmetricKeyType !== "ed25519" || publicKey.asymmetricKeyType !== "ed25519") {
      throw new Error("not_ed25519");
    }

    const derived = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    if (!Buffer.isBuffer(derived) || !derived.equals(publicBytes) || derived.subarray(-32).toString('base64') !== record.deviceId) {
      throw new Error("public_key_mismatch");
    }
    if (!verify(null, identityProofPayload(record), publicKey, proofBytes)) {
      throw new Error("proof_invalid");
    }
    return { privateKey, publicKey };
  } catch (error) {
    if (error instanceof DeckError) throw error;
    throw new DeckError("identity_invalid");
  }
}

export function createIdentity(): LoadedIdentity {
  const generated = generateKeyPairSync("ed25519");
  const privateBytes = generated.privateKey.export({ format: "der", type: "pkcs8" });
  const publicBytes = generated.publicKey.export({ format: "der", type: "spki" });
  if (!Buffer.isBuffer(privateBytes) || !Buffer.isBuffer(publicBytes)) {
    throw new DeckError("identity_invalid");
  }

  const deviceId = publicBytes.subarray(-32).toString('base64');
  const publicKey = publicBytes.toString("base64");
  const record: IdentityRecord = {
    format: IDENTITY_FORMAT,
    deviceId,
    publicKey,
    privateKey: privateBytes.toString("base64"),
    // deviceId 与公钥一起进入签名载荷，打开时重新验签以确认文件未被拼接。
    proof: sign(null, identityProofPayload({ deviceId, publicKey }), generated.privateKey).toString("base64"),
  };

  const keys = verifyIdentityRecord(record);
  return { record, ...keys };
}

export function loadIdentity(root: string): LoadedIdentity {
  const bytes = readPrivateFile(
    root,
    IDENTITY_FILE,
    MAX_IDENTITY_BYTES,
    "identity_missing",
    "identity_invalid",
  );
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new DeckError("identity_invalid");
  }
  const parsed = identityRecordSchema.safeParse(value);
  if (!parsed.success) throw new DeckError("identity_invalid");
  const record = parsed.data as unknown as IdentityRecord;
  const keys = verifyIdentityRecord(record);
  return { record, ...keys };
}

export function writeIdentity(root: string, record: IdentityRecord): void {
  writePrivateFileAtomic(
    root,
    IDENTITY_FILE,
    Buffer.from(JSON.stringify(record), "utf8"),
    "identity_invalid",
  );
}
