/** Returns the request after the marker, "" if nothing follows it, or null if the message is not a request. */
export function readMarker(message: string, marker = "&ai"): string | null {
  const match = new RegExp(`^\\s*${marker[0]}\\s*${marker.slice(1)}(?=[\\s:]|$)[\\s:]*`, "i").exec(message);
  return match ? message.slice(match[0].length).trimEnd() : null;
}

/**
 * Returns the request after the spoken keyword, "" if nothing follows it, or null if the note does not begin with it.
 * Whisper chooses the punctuation, so "Agent, open it", "Agent. Open it" and "agent - open it" are the same.
 */
export function afterKeyword(text: string, keyword = "agent"): string | null {
  const word = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^[^\\p{L}\\p{N}]*${word}(?![\\p{L}\\p{N}]|['’]\\p{L})[^\\p{L}\\p{N}]*`, "iu").exec(text);
  return match ? text.slice(match[0].length).trim() : null;
}
