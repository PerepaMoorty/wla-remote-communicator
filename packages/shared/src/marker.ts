/** Returns the request after the marker, "" if nothing follows it, or null if the message is not a request. */
export function readMarker(message: string, marker = "#ai"): string | null {
  const match = new RegExp(`^\\s*#\\s*${marker.slice(1)}(?=[\\s:]|$)[\\s:]*`, "i").exec(message);
  return match ? message.slice(match[0].length).trimEnd() : null;
}

/** The request after the voice keyword, or null if the words do not begin with it. */
export function afterKeyword(text: string, keyword = "agent"): string | null {
  const match = new RegExp(`^[\\s"'(]*${keyword.replace(/[^\w ]/g, "")}(?![\\w'’])[\\s,.:;!?-]*`, "i").exec(text);
  return match ? text.slice(match[0].length).trim() : null;
}
