import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { dataFolders, loadConfig, openVault, ShownError, type Vault } from "@wla/shared";
import { explain, gmailCalls, gmailStore, guardedAuth, SCOPES, type Account } from "./gmail-client.ts";

// Run by me at the laptop: node packages/control/src/gmail-sign-in.ts <alias> [--client <file>]

const WAIT_MINUTES = 5;

/** Saves Google's downloaded client file in the vault, for every account or only for `alias`. */
export function importClient(folder: string, vault: Vault, file: string, alias?: string): void {
  let client;
  try {
    client = JSON.parse(readFileSync(file, "utf8")).installed;
  } catch {
    throw new ShownError("The client file could not be read. It must be the JSON file downloaded from Google.");
  }
  if (!client?.client_id || !client.client_secret) throw new ShownError('This is not a client file of the type "Desktop app".');
  gmailStore(folder, vault).saveClient({ id: client.client_id, secret: client.client_secret }, alias);
}

/** Signs in through the browser and saves the result. `show` receives the address to open. */
export async function signIn(options: { folder: string; vault: Vault; account: Account; show: (url: string) => void; rootUrl?: string }): Promise<void> {
  const { account, rootUrl } = options;
  const store = gmailStore(options.folder, options.vault);
  const client = store.client(account.alias);

  // Google sends the browser back to this small server, which only this laptop can reach
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const google = guardedAuth(client, rootUrl, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const { codeVerifier, codeChallenge } = await google.generateCodeVerifierAsync();
    const state = randomBytes(32).toString("base64url");

    const code = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ShownError(`Nobody signed in within ${WAIT_MINUTES} minutes. Run the command again.`)), WAIT_MINUTES * 60_000);
      server.on("request", (request, response) => {
        const answer = new URL(request.url ?? "/", "http://127.0.0.1").searchParams;
        response.setHeader("Content-Type", "text/plain; charset=utf-8").setHeader("Connection", "close");
        // Any web page can call this address, so only the answer to our own request counts
        if (answer.get("state") !== state) return void response.writeHead(400).end("Not a sign-in answer.");
        clearTimeout(timer);
        response.end("Done. The terminal window shows the result. You can close this tab.");
        const received = answer.get("code");
        if (received) resolve(received);
        else reject(new ShownError("Google did not allow the sign-in. Nothing was saved."));
      });
    });
    options.show(google.generateAuthUrl({
      access_type: "offline", // gives a refresh token, so control can keep working without me
      prompt: "consent",
      scope: SCOPES,
      state,
      login_hint: account.address,
      code_challenge: codeChallenge,
      code_challenge_method: "S256" as never, // the library's own type for this is not exported
    }));

    const { tokens } = await google.getToken({ code: await code, codeVerifier });
    const granted = tokens.scope?.split(" ") ?? [];
    if (!SCOPES.every((scope) => granted.includes(scope))) throw new ShownError("Both permissions are needed. Run the command again and tick both boxes.");
    if (!tokens.refresh_token) throw new ShownError("Google gave no lasting sign-in. Run the command again.");
    google.setCredentials(tokens);
    const address = (await gmailCalls(google, rootUrl).address()).toLowerCase();
    if (address !== account.address.toLowerCase()) {
      throw new ShownError(`You signed in to a different Google account than the one configured for "${account.alias}". Nothing was saved.`);
    }
    store.saveToken(account.alias, { address, refresh_token: tokens.refresh_token, access_token: tokens.access_token, expiry_date: tokens.expiry_date });
  } catch (error) {
    throw explain(account.alias, error);
  } finally {
    server.close();
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ options: { client: { type: "string" } }, allowPositionals: true });
  const [alias] = positionals;
  if (!alias && !values.client) throw new ShownError("Usage: node packages/control/src/gmail-sign-in.ts <alias> [--client <file>]");
  const folders = dataFolders();
  const { gmailAccounts } = loadConfig(folders.config);
  const account = gmailAccounts.find((item) => item.alias === alias);
  if (alias && !account) throw new ShownError(`"${alias}" is not in the configuration. Accounts: ${gmailAccounts.map((item) => item.alias).join(", ") || "none"}.`);

  const vault = openVault(folders.control);
  if (values.client) {
    importClient(folders.control, vault, values.client, alias);
    console.log("The client file is saved, encrypted. Now delete the downloaded file.");
  }
  if (!account) return;
  await signIn({
    folder: folders.control, vault, account,
    show(url) {
      console.log(`Sign in with the account for "${account.alias}". If no browser opens, open this address on this laptop:\n\n${url}\n`);
      spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { stdio: "ignore" }).on("error", () => {});
    },
  });
  console.log(`Signed in. "${account.alias}" is ready.`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof ShownError ? error.message : `Sign-in failed: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
