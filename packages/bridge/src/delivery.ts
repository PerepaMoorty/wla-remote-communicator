import type { Connection } from "@wla/shared";
import type { DownloadableMessage } from "baileys";
import type { Entry, Spool } from "./spool.ts";

const VOICE_TRIES = 3;

/** Hands waiting messages to control in order. A message leaves the spool only after control has saved it. */
export function makeDelivery(options: {
  spool: Spool;
  download: (voice: DownloadableMessage) => Promise<Buffer>;
  log: (text: string) => void;
  retryMs?: number;
}) {
  const { spool, download, log, retryMs = 5_000 } = options;
  let control: Connection | null = null;
  let online = false;
  let backlogDone = false;
  let toldAboutBacklog = false;
  let running = false;
  let voiceFailures = 0;

  /** Adds the sound to a voice note. Returns null once it is clear that the sound cannot be downloaded. */
  async function complete({ message, voice }: Entry) {
    if (message.kind !== "voice") return message;
    try {
      const audio = await download(voice!);
      voiceFailures = 0;
      return { ...message, audio: audio.toString("base64") };
    } catch (error) {
      // Without internet every try fails, so only tries while WhatsApp is connected count
      if (!online || ++voiceFailures < VOICE_TRIES) throw error;
      voiceFailures = 0;
      log("a voice note was skipped because it could not be downloaded");
      return null;
    }
  }

  async function run(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (control) {
        const next = spool.next();
        if (next) {
          const message = await complete(next.entry);
          if (message) await control?.call("incoming", message);
          if (!control) return;
          spool.delivered(next.seq);
        } else if (backlogDone && !toldAboutBacklog) {
          toldAboutBacklog = true;
          await control.call("backlogFinished").catch((error) => {
            toldAboutBacklog = false;
            throw error;
          });
        } else return;
      }
    } catch (error) {
      log(`delivery will be tried again: ${(error as Error).message}`);
      setTimeout(() => void run(), retryMs).unref();
    } finally {
      running = false;
    }
  }

  return {
    run,
    /** Called each time the connection to control is made. Control may have restarted, so it is told everything again. */
    controlConnected(connection: Connection): void {
      control = connection;
      toldAboutBacklog = false;
      void connection.closed.then(() => {
        if (control === connection) control = null;
      });
      if (online) void connection.call("online", { connected: true }).catch(() => {});
      void run();
    },
    async setOnline(connected: boolean): Promise<void> {
      online = connected;
      if (!connected) backlogDone = toldAboutBacklog = false; // the next connection brings a new backlog
      await control?.call("online", { connected }).catch(() => {}); // repeated when control connects again
    },
    backlogFinished(): void {
      backlogDone = true;
      void run();
    },
  };
}
