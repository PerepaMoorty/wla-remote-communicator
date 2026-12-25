import { realpathSync } from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import type { Config } from "./config.ts";

// Always secured, whatever the configuration says (design section 8.2)
const ALWAYS_SECURED_NAMES = [
  "AppData", ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".claude", ".codex",
  ".env*", ".npmrc", ".pypirc", ".netrc", "_netrc", ".git-credentials", "id_rsa*", "id_ed25519*", "id_ecdsa*",
  "*credentials*.json", "client_secret*.json", "*.pem", "*.key", "*.pfx", "*.p12", "*.ppk", "*.kdbx", "*.kdb",
  "*.1pux", "*.opvault", "*.agilekeychain", "NTUSER.DAT*", "$Recycle.Bin", "System Volume Information",
];
const ALWAYS_SECURED_PATHS = [
  process.env.SystemRoot ?? "C:\\Windows",
  process.env.ProgramData ?? "C:\\ProgramData",
  process.env.ProgramFiles ?? "C:\\Program Files",
  process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
];

const lower = (path: string) => path.toLowerCase();

export function isInside(path: string, folder: string): boolean {
  const child = lower(resolve(path));
  const parent = lower(resolve(folder));
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function nameMatcher(patterns: string[]): RegExp {
  const parts = patterns.map((p) => p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", "."));
  return new RegExp(`^(?:${parts.join("|")})$`, "i");
}

/** Follows links to the real location. For a file that does not exist yet, it resolves the nearest existing folder. */
export function realPath(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parse(full).root === full) throw error;
    return join(realPath(dirname(full)), basename(full));
  }
}

export type PathRules = { check(path: string): { path: string } | { refused: string }; isSecured(path: string): boolean };

/** Builds the check used before any file is touched. `check` returns the real path or the reason it is refused. */
export function pathRules(config: Pick<Config, "allowedRoots" | "outputFolder" | "securedPaths" | "securedPatterns">): PathRules {
  const names = nameMatcher([...ALWAYS_SECURED_NAMES, ...config.securedPatterns]);
  const secured = [...ALWAYS_SECURED_PATHS, ...config.securedPaths].flatMap((path) => {
    try {
      return [path, realPath(path)];
    } catch {
      return [path];
    }
  });
  const roots = [...config.allowedRoots, config.outputFolder].map((root) => {
    try {
      return realPath(root);
    } catch {
      return root;
    }
  });
  const isSecured = (path: string) =>
    secured.some((folder) => isInside(path, folder)) || path.split(/[\\/]/).some((part) => names.test(part));

  return {
    isSecured,
    check(path) {
      // Network and device paths, and hidden streams such as "file.txt:stream", can point past the checks
      if (/^[\\/]{2}/.test(path) || path.slice(2).includes(":") || path.includes("\0")) return { refused: "unsupported path" };
      let real: string;
      try {
        real = realPath(path);
      } catch {
        return { refused: "cannot be opened" };
      }
      if (/^[\\/]{2}/.test(real)) return { refused: "unsupported path" };
      if (isSecured(path) || isSecured(real)) return { refused: "secured" };
      if (!roots.some((root) => isInside(real, root))) return { refused: "outside the allowed folders" };
      return { path: real };
    },
  };
}

const BLOCKED_TYPES = new Set((
  "exe com scr pif bat cmd ps1 psm1 psd1 ps1xml vbs vbe js jse mjs cjs ws wsf wsh msi msp mst msix appx appxbundle msixbundle " +
  "lnk url scf inf reg hta cpl msc jar py pyw pyz sh bash rb pl php dll ocx sys drv chm hlp gadget application appref-ms " +
  "settingcontent-ms library-ms search-ms iso img vhd vhdx docm dotm xlsm xltm xlam pptm potm ppam ppsm sldm xll one " +
  "wsb diagcab rdp accdb accde accda mdb mde iqy oqy slk xlsb xla jnlp appinstaller"
).split(" "));

const WEB_TYPES = new Set("html htm xhtml xht shtml mht mhtml svg svgz xml".split(" "));

/** True for files that a browser opens. They can contact websites by themselves, and so send out text they contain. */
export const isWebPageType = (name: string) => WEB_TYPES.has(name.replace(/[. ]+$/, "").split(".").pop()!.toLowerCase());

/** True for scripts, programs and other files that can run code when opened. */
export const isRunnableType = (name: string) =>
  BLOCKED_TYPES.has(name.replace(/[. ]+$/, "").split(".").pop()!.toLowerCase());
