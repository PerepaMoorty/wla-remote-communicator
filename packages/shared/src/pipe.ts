import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";

// Node cannot limit a pipe to chosen Windows accounts, so each side proves it holds the key file for its role.
// Only that role's account and control can read the file. The key itself is never sent.

export const ROLES = ["bridge", "agent", "runner", "runner-net", "desktop"] as const;
export type Role = (typeof ROLES)[number];
export type Handler = (params: any) => unknown;
export type Handlers = Record<string, Handler>;

const MAX_MESSAGE = 64 * 1024 * 1024;
const MAX_EARLY = 100;
const LOGIN_TIMEOUT_MS = 5_000;

export const pipePath = (name = process.env.WLA_PIPE ?? "wla-control") => `\\\\.\\pipe\\${name}`;

export function createKeys(folder: string): void {
  mkdirSync(folder, { recursive: true });
  for (const role of ROLES) {
    try {
      writeFileSync(join(folder, `${role}.key`), randomBytes(32).toString("hex"), { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

function readKey(folder: string, role: Role): Buffer {
  const key = Buffer.from(readFileSync(join(folder, `${role}.key`), "utf8").trim(), "hex");
  if (key.length !== 32) throw new Error(`The connection key for ${role} is damaged`);
  return key;
}

const proof = (key: Buffer, side: string, role: string, a: string, b: string) =>
  createHmac("sha256", key).update(`${side}|${role}|${a}|${b}`).digest("hex");

function sameProof(given: unknown, expected: string): boolean {
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** An error whose message is safe to show me, sent across the pipe as it is. */
export class ShownError extends Error {}

/** One authenticated connection. Either side can call the other's handlers. */
export class Connection {
  readonly closed: Promise<void>;
  #socket: Socket;
  #handlers: Handlers;
  #nextId = 1;
  #waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

  constructor(socket: Socket, handlers: Handlers, lines: LineReader) {
    this.#socket = socket;
    this.#handlers = handlers;
    this.closed = new Promise((resolve) => {
      const done = () => {
        resolve(); // first, so that control knows that a process is gone before it handles the calls that failed with it
        for (const { reject } of this.#waiting.values()) reject(new Error("The connection closed"));
        this.#waiting.clear();
      };
      if (socket.destroyed) done();
      else socket.once("close", done);
    });
    lines.onLine = (line) => void this.#receive(line);
  }

  get open(): boolean {
    return !this.#socket.destroyed;
  }

  call<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    if (!this.open) return Promise.reject(new Error("The connection closed"));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  close(): void {
    this.#socket.destroy();
  }

  #send(message: object): void {
    if (this.open) this.#socket.write(JSON.stringify(message) + "\n");
  }

  async #receive(line: string): Promise<void> {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return this.close();
    }
    if (typeof message?.method === "string") {
      try {
        if (!Object.hasOwn(this.#handlers, message.method)) throw new Error(`Unknown method ${message.method}`);
        const result = await this.#handlers[message.method]!(message.params);
        this.#send({ id: message.id, result: result ?? null });
      } catch (error) {
        this.#send({ id: message.id, error: (error as Error).message, shown: error instanceof ShownError });
      }
      return;
    }
    const waiting = this.#waiting.get(message?.id);
    if (!waiting) return;
    this.#waiting.delete(message.id);
    if (typeof message.error === "string") waiting.reject(message.shown ? new ShownError(message.error) : new Error(message.error));
    else waiting.resolve(message.result);
  }
}

class LineReader {
  #onLine: ((line: string) => void) | null = null;
  #early: string[] = []; // arrived while nobody was listening, such as a first request right behind the sign-in
  #parts: Buffer[] = [];
  #size = 0;

  constructor(socket: Socket) {
    socket.on("data", (data: Buffer) => {
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        const line = Buffer.concat([...this.#parts, data.subarray(start, end)]).toString("utf8");
        this.#parts = [];
        this.#size = 0;
        start = end + 1;
        if (this.#onLine) this.#onLine(line);
        else if (this.#early.push(line) > MAX_EARLY) return void socket.destroy();
      }
      if (start < data.length) {
        this.#parts.push(data.subarray(start));
        this.#size += data.length - start;
        if (this.#size > MAX_MESSAGE) socket.destroy();
      }
    });
  }

  set onLine(listener: ((line: string) => void) | null) {
    this.#onLine = listener;
    while (this.#onLine && this.#early.length) this.#onLine(this.#early.shift()!);
  }

  next(socket: Socket): Promise<any> {
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("The other side closed the connection during sign-in"));
      const timer = setTimeout(() => (socket.destroy(), fail()), LOGIN_TIMEOUT_MS);
      socket.once("close", fail);
      this.onLine = (line) => {
        clearTimeout(timer);
        socket.off("close", fail);
        this.onLine = null;
        try {
          resolve(JSON.parse(line));
        } catch {
          socket.destroy();
          reject(new Error("Unreadable sign-in message"));
        }
      };
    });
  }
}

export type PipeServer = {
  /** The live connection for a role, or undefined while that process is not connected. */
  get(role: Role): Connection | undefined;
  close(): Promise<void>;
};

/** Used by control only. */
export function listen(options: {
  keys: string;
  handlers: (role: Role) => Handlers;
  onConnect?: (role: Role, connection: Connection) => void;
  onDisconnect?: (role: Role) => void;
  onRefused?: (reason: string) => void;
  pipe?: string;
}): Promise<PipeServer> {
  const live = new Map<Role, Connection>();
  const server = createServer(async (socket) => {
    socket.on("error", () => {});
    const lines = new LineReader(socket);
    try {
      const hello = await lines.next(socket);
      const role = ROLES.find((known) => known === hello?.role);
      if (!role || !/^[0-9a-f]{64}$/.test(hello.nonce)) throw new Error("Unknown process");
      const key = readKey(options.keys, role);
      const nonce = randomBytes(32).toString("hex");
      const answer = lines.next(socket);
      socket.write(JSON.stringify({ nonce, proof: proof(key, "control", role, hello.nonce, nonce) }) + "\n");
      if (!sameProof((await answer)?.proof, proof(key, "client", role, nonce, hello.nonce))) throw new Error(`Wrong key for ${role}`);

      const connection = new Connection(socket, options.handlers(role), lines);
      const old = live.get(role);
      live.set(role, connection);
      if (old) { // a restarted process replaces its old connection
        old.close();
        options.onDisconnect?.(role);
      }
      socket.write(JSON.stringify({ ready: true }) + "\n");
      void connection.closed.then(() => {
        if (live.get(role) !== connection) return;
        live.delete(role);
        options.onDisconnect?.(role);
      });
      options.onConnect?.(role, connection);
    } catch (error) {
      socket.destroy();
      options.onRefused?.((error as Error).message);
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // `exclusive` pipes fail if another program already holds the name
    server.listen({ path: options.pipe ?? pipePath(), readableAll: true, writableAll: true }, () =>
      resolve({
        get: (role) => (live.get(role)?.open ? live.get(role) : undefined),
        close: () => new Promise((done) => {
          for (const connection of live.values()) connection.close();
          server.close(() => done());
        }),
      }));
  });
}

/** Connects one process to control and checks that the other side really is control. */
export async function connect(options: { role: Role; keys: string; handlers?: Handlers; pipe?: string }): Promise<Connection> {
  const key = readKey(options.keys, options.role);
  const socket = createConnection(options.pipe ?? pipePath());
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.on("error", () => {});
  const lines = new LineReader(socket);
  const nonce = randomBytes(32).toString("hex");
  const challenge = lines.next(socket);
  socket.write(JSON.stringify({ role: options.role, nonce }) + "\n");
  const { nonce: theirs, proof: theirProof } = await challenge;
  if (!sameProof(theirProof, proof(key, "control", options.role, nonce, String(theirs)))) {
    socket.destroy();
    throw new Error("The program on the other end of the pipe is not control");
  }
  const ready = lines.next(socket);
  socket.write(JSON.stringify({ proof: proof(key, "client", options.role, String(theirs), nonce) }) + "\n");
  await ready;
  return new Connection(socket, options.handlers ?? {}, lines);
}

/** Keeps a process connected to control, trying again whenever the connection drops. */
export async function stayConnected(options: Parameters<typeof connect>[0] & {
  onConnect?: (connection: Connection) => void | Promise<void>;
  signal?: AbortSignal;
  log?: (message: string) => void;
}): Promise<void> {
  let lastProblem = "";
  while (!options.signal?.aborted) {
    try {
      const connection = await connect(options);
      lastProblem = "";
      options.log?.("connected to control");
      const stop = () => connection.close();
      options.signal?.addEventListener("abort", stop, { once: true });
      await options.onConnect?.(connection);
      await connection.closed;
      options.signal?.removeEventListener("abort", stop);
      options.log?.("connection to control closed");
    } catch (error) {
      const problem = (error as Error).message;
      if (problem !== lastProblem) options.log?.(`waiting for control: ${problem}`);
      lastProblem = problem;
    }
    if (!options.signal?.aborted) await new Promise((done) => setTimeout(done, 2_000));
  }
}
