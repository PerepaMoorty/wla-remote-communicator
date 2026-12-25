export const REMOVED = "[secret removed]";

// Lengths are limited so that an odd or hostile file cannot make a pattern take minutes.
// Known formats first, then "password: value" style pairs. This supports the secured list; it cannot find every secret.
const FORMATS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[A-Z0-9]{16}\b/g, // AWS key ID
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bsk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI and similar
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe
  /\bwhsec_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google API key
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g, // Google client secret
  /\bya29\.[A-Za-z0-9_-]{20,}/g, // Google access token
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bpypi-[A-Za-z0-9_-]{50,}/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /\b\d{8,10}:AA[A-Za-z0-9_-]{32,}/g, // Telegram bot
  /\beyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,8000}\.[A-Za-z0-9_-]{10,}/g, // JSON web token
];
const URL_LOGIN = /\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s:/@]+):([^\s@/]{3,})@/gi;
const LABELLED =
  /((?<![A-Za-z])["']?(?:[A-Za-z0-9]{1,40}[_-]){0,5}(?:password|passwd|passphrase|pwd|passcode|api[ _-]?key|secret[ _-]?key|access[ _-]?key|client[ _-]?secret|auth[ _-]?token|access[ _-]?token|refresh[ _-]?token|private[ _-]?key|secret|token)["']?\s*(?::=|=>|[:=]|\bis\b)\s*)("[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"',;]{4,})/gi;

/** Replaces passwords and keys in text. `found` says how many were removed. */
export function removeSecrets(text: string): { text: string; found: number } {
  let found = 0;
  let clean = text;
  for (const format of FORMATS) clean = clean.replace(format, () => (found++, REMOVED));
  clean = clean.replace(URL_LOGIN, (_all, start: string) => (found++, `${start}:${REMOVED}@`));
  clean = clean.replace(LABELLED, (all: string, label: string, value: string) => {
    // "password is required" and "token: see below" are ordinary sentences
    const bare = value.replace(/^["']|["']$/g, "");
    if (bare.startsWith("[secret")) return all;
    const looksReal = /["']/.test(value[0]!) || /[=:]/.test(label.trimEnd().slice(-1)) || /\d/.test(bare) && bare.length >= 6;
    if (!looksReal) return all;
    found++;
    return label + REMOVED;
  });
  return { text: clean, found };
}
