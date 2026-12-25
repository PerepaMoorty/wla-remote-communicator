import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type Text = { text: string; pages?: { page: number; text: string }[] };
export type Worker = {
  /** null: no text in it. The text can still hold secrets: use removeSecrets before showing or storing it. */
  extractText(path: string): Promise<Text | null>;
  transcribe(audio: Buffer): Promise<{ text: string; clear: boolean }>;
  /** One vector per picture, or null for one that cannot be read. */
  pictureVectors(paths: string[]): Promise<(Float32Array | null)[]>;
  textVector(description: string): Promise<Float32Array>;
  close(): void;
};

/** The worker itself cannot start, so the file or recording is not to blame. */
export class WorkerUnavailable extends Error {}
/** Another program has the file open. */
export class FileLocked extends Error {}

const START_SECONDS = 120; // loading a model from a cold disk
const SCRIPT = join(import.meta.dirname, "..", "python", "worker.py");
const HINT = "Run packages/agent/python/install.ps1 to install the packages and models.";

type Answer = { ready?: boolean; result?: unknown; error?: string; locked?: boolean };

/** One Python process for one kind of work. It starts when first needed and ends when idle, which frees its memory. */
function helper(kind: string, python: string, modelFolder: string, limits: { seconds: number; idleMinutes: number }) {
  let child: ChildProcessWithoutNullStreams | null = null;
  let waiting: { resolve: (answer: Answer) => void; reject: (error: Error) => void } | null = null;
  let idle: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;

  function stop(reason: string) {
    clearTimeout(idle);
    child?.kill();
    child = null;
    waiting?.reject(new Error(reason));
  }

  function nextAnswer(seconds: number): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => stop(`took longer than ${seconds} seconds`), seconds * 1000);
      const done = () => ((waiting = null), clearTimeout(timer));
      waiting = { resolve: (answer) => (done(), resolve(answer)), reject: (error) => (done(), reject(error)) };
    });
  }

  async function start() {
    const started = spawn(python, ["-I", "-X", "utf8", SCRIPT, kind, modelFolder], {
      windowsHide: true,
      // Only what Windows and the libraries need. "Offline" stops the model library from looking online.
      env: {
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
        USERPROFILE: process.env.USERPROFILE, HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
      },
    });
    child = started;
    let lastError = "";
    // Once a process has been replaced, nothing it still says may answer a newer request
    const ended = (reason: string) => {
      if (child === started) stop(reason);
    };
    started.on("error", (error) => ended(error.message));
    started.on("exit", (code) => ended(`the ${kind} process ended (code ${code}) ${lastError}`.trim()));
    started.stdin.on("error", () => {}); // "exit" reports it
    started.stderr.on("data", (data: Buffer) => (lastError = data.toString().trim().slice(-300)));
    createInterface({ input: started.stdout }).on("line", (line) => {
      if (child === started) waiting?.resolve(JSON.parse(line) as Answer);
    });
    try {
      const answer = await nextAnswer(START_SECONDS);
      if (!answer.ready) throw new Error(answer.error);
    } catch (error) {
      stop("did not start");
      throw new WorkerUnavailable(`The ${kind} worker did not start: ${(error as Error).message}. ${HINT}`);
    }
  }

  async function run<T>(request: object): Promise<T> {
    if (closed) throw new WorkerUnavailable("The worker is closed");
    clearTimeout(idle);
    if (!child) await start();
    const answer = nextAnswer(limits.seconds);
    child!.stdin.write(JSON.stringify(request) + "\n");
    const { result, error, locked } = await answer;
    idle = setTimeout(() => stop("idle"), limits.idleMinutes * 60_000).unref();
    if (error) throw locked ? new FileLocked("open in another program") : new Error(`could not be read (${error})`);
    return result as T;
  }

  return {
    ask<T>(request: object): Promise<T> {
      const result = queue.then(() => run<T>(request)); // one at a time
      queue = result.catch(() => {});
      return result;
    },
    close() {
      closed = true;
      stop("the worker was closed");
    },
  };
}

function toVector(base64: string): Float32Array {
  const bytes = Buffer.from(base64, "base64");
  return new Float32Array(Uint8Array.from(bytes).buffer);
}

// Whisper's average confidence per word piece (0 is certain). Measured in tests/integration/voice.test.ts.
const CLEAR = -0.5;

/**
 * Starts the Python helpers: one process each for documents, voice and pictures. A document that crashes or hangs
 * its process therefore cannot disturb a voice note, and the next request simply starts a new process.
 */
export function startWorker(options: { python: string; modelFolder: string }): Worker {
  const { python, modelFolder } = options;
  const text = helper("text", python, modelFolder, { seconds: 30, idleMinutes: 2 });
  const voice = helper("voice", python, modelFolder, { seconds: 300, idleMinutes: 5 });
  const pictures = helper("pictures", python, modelFolder, { seconds: 60, idleMinutes: 5 });
  return {
    extractText: (path) => text.ask({ path }),
    async transcribe(audio) {
      const heard = await voice.ask<{ text: string; confidence: number }>({ audio: audio.toString("base64") });
      return { text: heard.text, clear: heard.confidence >= CLEAR };
    },
    pictureVectors: async (paths) =>
      (await pictures.ask<(string | null)[]>({ paths })).map((vector) => (vector ? toVector(vector) : null)),
    textVector: async (description) => toVector(await pictures.ask({ description })),
    close() {
      for (const each of [text, voice, pictures]) each.close();
    },
  };
}
