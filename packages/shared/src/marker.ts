// shortcut: the marker is fixed here, read it from the config file once that exists
const MARKER = /^\s*#\s*ai(?=[\s:]|$)[\s:]*/i;

/** Returns the request after "#ai", "" if nothing follows it, or null if the message is not a request. */
export function readMarker(message: string): string | null {
  const match = MARKER.exec(message);
  return match ? message.slice(match[0].length).trimEnd() : null;
}
