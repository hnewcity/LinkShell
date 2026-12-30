import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";

/** Only an entry point physically inside a complete app may claim app-managed updates. */
export function standaloneBundle(entry = process.argv[1] ?? ""): string | undefined {
  let path: string;
  try { path = realpathSync(entry); } catch { return undefined; }
  if (process.platform === "win32") {
    // root/runtime/cli/dist/cli/src/index.js; never trust an environment variable alone.
    const root = dirname(dirname(dirname(dirname(dirname(dirname(path))))));
    if (path.toLowerCase() !== join(root, "runtime/cli/dist/cli/src/index.js").toLowerCase()) return undefined;
    return existsSync(join(root, "standalone.json")) && existsSync(join(root, "runtime/node.exe")) && existsSync(join(root, "LinkShell.exe")) ? root : undefined;
  }
  if (process.platform === "linux") {
    // root/runtime/cli/dist/cli/src/index.js beside root/standalone.json and root/runtime/node: /opt/LinkShell,
    // an unpacked tarball, or the copy an AppImage keeps outside its mount (~/.local/share/LinkShell/runtime).
    const root = dirname(dirname(dirname(dirname(dirname(dirname(path))))));
    if (path === join(root, "runtime/cli/dist/cli/src/index.js") && existsSync(join(root, "standalone.json")) && existsSync(join(root, "runtime/node"))) return root;
  }
  const marker = ".app/Contents/Resources/runtime/cli/";
  const index = path.lastIndexOf(marker);
  if (index < 0) return undefined;
  const app = path.slice(0, index + 4);
  return existsSync(join(app, "Contents/Resources/standalone.json")) && existsSync(join(app, "Contents/MacOS/node")) ? app : undefined;
}

/** Reads the bundle version from `standalone.json` when available. */
export function standaloneVersion(bundlePath = standaloneBundle()): string | undefined {
  if (!bundlePath) return undefined;
  const manifest = process.platform === "win32" || process.platform === "linux"
    ? join(bundlePath, "standalone.json")
    : join(bundlePath, "Contents/Resources/standalone.json");
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { cliVersion?: unknown; version?: unknown };
    if (typeof parsed.cliVersion === "string" && parsed.cliVersion.trim()) return parsed.cliVersion.trim();
    if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
  } catch {}
  return undefined;
}

/** True when `bundlePath` is an installed macOS Applications standalone bundle (`/Applications` or `~/Applications`). */
export function isMacApplicationsBundle(bundlePath: string | undefined, userHome = homedir()): boolean {
  if (!bundlePath || !bundlePath.endsWith(".app")) return false;
  const normalized = resolve(bundlePath);
  const candidates = [
    "/Applications/LinkShell.app",
    resolve(join(userHome, "Applications/LinkShell.app")),
  ];
  return candidates.includes(normalized);
}

/**
 * What starts the Linux desktop window for this install: its own `linkshell-desktop` (.deb,
 * tarball), or the AppImage that last refreshed this runtime copy (it records itself in `appimage`).
 */
export function linuxDesktopExecutable(bundlePath = standaloneBundle()): string | undefined {
  if (!bundlePath) return undefined;
  // An AppImage's runtime copy holds neither: it has no window of its own.
  for (const name of ["start-linkshell", "linkshell-desktop"]) {
    if (existsSync(join(bundlePath, "linkshell-desktop")) && existsSync(join(bundlePath, name))) return join(bundlePath, name);
  }
  try {
    const recorded = readFileSync(join(bundlePath, "appimage"), "utf8").trim();
    return recorded.startsWith("/") && existsSync(recorded) ? recorded : undefined;
  } catch { return undefined; }
}
