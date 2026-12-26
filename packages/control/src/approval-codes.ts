import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Vault } from "@wla/shared";
import { checkCode } from "./one-time-code.ts";

const MAX_WRONG = 5;
const FIX = "Set it up at the laptop: see \"Commands\" in docs/installation.md.";

type State = { secret: string; lastStep: number; wrong: number };

/** The secret shared with my authenticator app, encrypted for control's Windows account. It can only be set at the laptop. */
export class ApprovalCodes {
  #file: string;
  #vault: Vault;
  #clock: () => number;

  constructor(folder: string, vault: Vault, clock: () => number = Date.now) {
    mkdirSync(folder, { recursive: true });
    this.#file = join(folder, "approval-codes.bin");
    this.#vault = vault;
    this.#clock = clock;
  }

  /** Why no code can be accepted, or null. */
  problem(): string | null {
    if (!existsSync(this.#file)) return `Your authenticator app is not set up yet. ${FIX}`;
    let state: State;
    try {
      state = this.#read();
    } catch {
      return `The saved secret of your authenticator app is damaged. ${FIX}`;
    }
    return state.wrong >= MAX_WRONG ? `Codes are locked after ${MAX_WRONG} wrong ones. ${FIX}` : null;
  }

  /** True once for a right code. Whatever it is, the result is saved before this returns, so a restart gives no extra tries. */
  accept(code: string): boolean {
    if (this.problem()) return false;
    const state = this.#read();
    const step = checkCode(Buffer.from(state.secret, "base64"), code.replace(/\s/g, ""), this.#clock(), state.lastStep);
    this.#write(step === null ? { ...state, wrong: state.wrong + 1 } : { ...state, lastStep: step, wrong: 0 });
    return step !== null;
  }

  /** Makes and saves a new secret if `confirm` shows that the app knows it. The old one works until then. */
  async setUp(confirm: (secret: string) => Promise<string>): Promise<boolean> {
    const secret = randomBytes(20);
    const code = (await confirm(base32(secret))).replace(/\s/g, "");
    const step = checkCode(secret, code, this.#clock(), 0);
    if (step === null) return false;
    this.#write({ secret: secret.toString("base64"), lastStep: step, wrong: 0 });
    return true;
  }

  #read = (): State => JSON.parse(this.#vault.decrypt(readFileSync(this.#file)).toString("utf8"));
  #write(state: State): void {
    writeFileSync(`${this.#file}.new`, this.#vault.encrypt(JSON.stringify(state)), { flush: true });
    renameSync(`${this.#file}.new`, this.#file);
  }
}

/** The form in which authenticator apps take a secret that is typed in. */
export function base32(data: Uint8Array): string {
  const bits = [...data].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((five) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(five.padEnd(5, "0"), 2)]).join("");
}
