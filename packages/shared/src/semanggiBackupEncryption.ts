// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { verifyBackup } from "./semanggiBackup.ts";

const MAGIC = Buffer.from("SHBK01");
const HEADER_SIZE = MAGIC.length + 12;
const TAG_SIZE = 16;
const CHUNK_SIZE = 64 * 1024;
const MANIFEST_LIMIT = 4 * 1024 * 1024;

const keyBytes = (key: Uint8Array): Buffer => {
  if (key.byteLength !== 32) throw new Error("backup_key_must_be_32_bytes");
  return Buffer.from(key);
};

const writeAll = (fd: number, bytes: Uint8Array) => {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const n = NodeFS.writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (n <= 0) throw new Error("backup_write_failed");
    offset += n;
  }
};

const transformFile = (
  source: string,
  target: string,
  key: Buffer,
  label: string,
  encrypt: boolean,
) => {
  const input = NodeFS.openSync(
    source,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  let output: number | undefined;
  try {
    const info = NodeFS.fstatSync(input);
    if (!info.isFile()) throw new Error("backup_file_not_regular");
    output = NodeFS.openSync(target, "wx", 0o600);
    let cipher: NodeCrypto.CipherGCM | NodeCrypto.DecipherGCM;
    let remaining: number;
    if (encrypt) {
      const nonce = NodeCrypto.randomBytes(12);
      cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(label));
      writeAll(output, Buffer.concat([MAGIC, nonce]));
      remaining = info.size;
    } else {
      if (info.size < HEADER_SIZE + TAG_SIZE) throw new Error("backup_ciphertext_truncated");
      const header = Buffer.alloc(HEADER_SIZE);
      if (
        NodeFS.readSync(input, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, MAGIC.length).equals(MAGIC)
      )
        throw new Error("backup_ciphertext_header");
      const decipher = NodeCrypto.createDecipheriv(
        "aes-256-gcm",
        key,
        header.subarray(MAGIC.length),
      );
      decipher.setAAD(Buffer.from(label));
      const tag = Buffer.alloc(TAG_SIZE);
      if (NodeFS.readSync(input, tag, 0, tag.length, info.size - TAG_SIZE) !== tag.length)
        throw new Error("backup_ciphertext_truncated");
      decipher.setAuthTag(tag);
      cipher = decipher;
      remaining = info.size - HEADER_SIZE - TAG_SIZE;
    }
    const buffer = Buffer.alloc(CHUNK_SIZE);
    let position = encrypt ? 0 : HEADER_SIZE;
    while (remaining > 0) {
      const n = NodeFS.readSync(input, buffer, 0, Math.min(buffer.length, remaining), position);
      if (n === 0) throw new Error("backup_file_truncated");
      writeAll(output, cipher.update(buffer.subarray(0, n)));
      remaining -= n;
      position += n;
    }
    writeAll(output, cipher.final());
    if (encrypt) writeAll(output, (cipher as NodeCrypto.CipherGCM).getAuthTag());
    NodeFS.fsyncSync(output);
  } finally {
    if (output !== undefined) NodeFS.closeSync(output);
    NodeFS.closeSync(input);
  }
};

const validNodePath = (path: string) =>
  path === "semanggi.sqlite" ||
  path === "native.sqlite" ||
  (/^attachments\/[^/\\]+$/.test(path) && ![".", ".."].includes(path.slice("attachments/".length)));

/** Encrypts a verified backup into a new directory. The caller retains the plaintext source. */
export const encryptBackup = (
  source: string,
  destination: string,
  key: Uint8Array,
  supportedDomainVersion: number,
): void => {
  const secret = keyBytes(key);
  const verified = verifyBackup(source, supportedDomainVersion);
  if (!verified.ok) throw new Error(`backup_unverified:${verified.reason}`);
  if (NodeFS.lstatSync(NodePath.join(source, "manifest.json")).size > MANIFEST_LIMIT)
    throw new Error("backup_manifest_too_large");
  NodeFS.mkdirSync(destination, { mode: 0o700 });
  try {
    for (const [index, entry] of verified.manifest.files.entries()) {
      transformFile(
        NodePath.join(source, entry.path),
        NodePath.join(destination, `${index}.enc`),
        secret,
        `file:${index}`,
        true,
      );
    }
    transformFile(
      NodePath.join(source, "manifest.json"),
      NodePath.join(destination, "manifest.enc"),
      secret,
      "manifest",
      true,
    );
  } catch (error) {
    NodeFS.rmSync(destination, { recursive: true, force: true });
    throw error;
  } finally {
    secret.fill(0);
  }
};

/** Authenticates an encrypted backup into a new private directory before returning it. */
export const decryptBackup = (
  source: string,
  destination: string,
  key: Uint8Array,
  supportedDomainVersion: number,
): void => {
  const secret = keyBytes(key);
  NodeFS.mkdirSync(destination, { mode: 0o700 });
  try {
    const manifestCipher = NodePath.join(source, "manifest.enc");
    if (NodeFS.lstatSync(manifestCipher).size > MANIFEST_LIMIT + HEADER_SIZE + TAG_SIZE)
      throw new Error("backup_manifest_too_large");
    const manifestNodePath = NodePath.join(destination, ".manifest.decrypting");
    transformFile(manifestCipher, manifestNodePath, secret, "manifest", false);
    const manifest: unknown = JSON.parse(NodeFS.readFileSync(manifestNodePath, "utf8"));
    if (
      !manifest ||
      typeof manifest !== "object" ||
      !("files" in manifest) ||
      !Array.isArray(manifest.files) ||
      manifest.files.length > 100_000
    )
      throw new Error("backup_manifest_invalid");
    const names = new Set<string>();
    for (const [index, item] of manifest.files.entries()) {
      if (
        !item ||
        typeof item.path !== "string" ||
        !validNodePath(item.path) ||
        names.has(item.path)
      )
        throw new Error("backup_manifest_invalid");
      names.add(item.path);
      const target = NodePath.join(destination, item.path);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true, mode: 0o700 });
      transformFile(NodePath.join(source, `${index}.enc`), target, secret, `file:${index}`, false);
    }
    NodeFS.renameSync(manifestNodePath, NodePath.join(destination, "manifest.json"));
    const verified = verifyBackup(destination, supportedDomainVersion);
    if (!verified.ok) throw new Error(`backup_unverified:${verified.reason}`);
  } catch (error) {
    NodeFS.rmSync(destination, { recursive: true, force: true });
    throw error;
  } finally {
    secret.fill(0);
  }
};
