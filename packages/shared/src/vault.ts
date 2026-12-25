import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Vault = { encrypt(data: string | Uint8Array): Buffer; decrypt(data: Uint8Array): Buffer };

// Windows encrypts the key for the current account (DPAPI), so a copy of the files is useless anywhere else.
function dpapi(action: "Protect" | "Unprotect", data: Buffer): Buffer {
  const script =
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    `$d=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${action}($d,$null,'CurrentUser'))`;
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: data.toString("base64"), encoding: "utf8", windowsHide: true,
  });
  if (run.status !== 0) throw new Error("Windows could not open the stored key. It only works for the account that created it.");
  return Buffer.from(run.stdout.trim(), "base64");
}

/** Opens the encrypted store in a folder, creating its key on first use. Used for WhatsApp and Gmail credentials (SR-07). */
export function openVault(folder: string): Vault {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "vault.key");
  let key: Buffer;
  if (existsSync(file)) {
    key = dpapi("Unprotect", readFileSync(file));
  } else {
    key = randomBytes(32);
    writeFileSync(file, dpapi("Protect", key), { flag: "wx" });
  }
  return {
    encrypt(data) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(data), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decrypt(data) {
      const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
    },
  };
}
