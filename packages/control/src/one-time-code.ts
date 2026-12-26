import { createHmac } from "node:crypto";

const STEP_MS = 30_000; // authenticator apps show a new code every 30 seconds

/** The six digits an authenticator app shows during one 30-second step (RFC 6238). */
export function codeAt(secret: Uint8Array, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const number = mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff;
  return String(number % 1_000_000).padStart(6, "0");
}

/**
 * Returns the step a code belongs to, or null if it is wrong, too old or already used.
 * Save the returned step and pass it as `lastStep` next time, so that no code works twice.
 */
export function checkCode(secret: Uint8Array, code: string, now: number, lastStep: number): number | null {
  const current = Math.floor(now / STEP_MS);
  // One step either side allows for typing time and a clock that is slightly off
  for (const step of [current - 1, current, current + 1]) {
    if (step > lastStep && codeAt(secret, step) === code) return step;
  }
  return null;
}
