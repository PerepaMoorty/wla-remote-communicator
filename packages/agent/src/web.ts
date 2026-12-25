import { isIP } from "node:net";
import { Refused } from "./session.ts";

/** Refuses addresses inside this laptop or its network. Returns the address as it will be shown to me. */
export function checkWebAddress(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Refused("That is not a web address");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  // shortcut: a public name that points to a local address is not noticed here; the runner checks the address it really connects to
  const local = isIP(host) !== 0 || !host.includes(".") || /\.(?:local|localhost|internal|lan|home|arpa)$/.test(host);
  if (!/^https?:$/.test(url.protocol) || local) throw new Refused("Only public web addresses are allowed");
  if (url.username || url.password) throw new Refused("Web addresses with a password in them are not allowed");
  return url.href;
}
