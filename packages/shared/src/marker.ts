/** Returns the request after the marker, "" if nothing follows it, or null if the message is not a request. */
export function readMarker(message: string, marker = "#ai"): string | null {
  const match = new RegExp(`^\\s*#\\s*${marker.slice(1)}(?=[\\s:]|$)[\\s:]*`, "i").exec(message);
  return match ? message.slice(match[0].length).trimEnd() : null;
}
