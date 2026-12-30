import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { cp, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/**
 * A Linux install: one folder holding this Electron (`linkshell-desktop`), `resources/app`,
 * `workspace`, `runtime` (Node and the CLI), `linkshell-screen` and `standalone.json`. It ships
 * three ways, recorded in `standalone.json`'s `format`: an AppImage (mounted read-only under /tmp
 * for as long as the window runs), a .deb in /opt/LinkShell, or a tarball unpacked anywhere.
 */
export type LinuxFormat = "appimage" | "deb" | "tarball";

export interface LinuxInstall {
  /** The folder this Electron runs from (the AppImage's mount while it runs). */
  root: string;
  format: LinuxFormat;
  /** The `.AppImage` file itself, which an update replaces. */
  appImage?: string;
  /** What the desktop entry and the autostart entry start. */
  exec: string;
}

/** The files of an install that the CLI, the Host and its service run from. */
const RUNTIME_ENTRIES = ["standalone.json", "runtime", "linkshell-screen", "linkshell", "LICENSE"];

export function detectLinuxInstall(root: string, env: NodeJS.ProcessEnv = process.env): LinuxInstall | undefined {
  if (!existsSync(join(root, "standalone.json")) || !existsSync(join(root, "linkshell-desktop")) || !existsSync(join(root, "runtime/node"))) return undefined;
  let format: LinuxFormat = "tarball";
  try {
    const value = (JSON.parse(readFileSync(join(root, "standalone.json"), "utf8")) as { format?: unknown }).format;
    if (value === "appimage" || value === "deb" || value === "tarball") format = value;
  } catch { /* An unreadable manifest is a tarball's: nothing is assumed about the system. */ }
  // The AppImage runtime sets both; APPDIR must be the folder this code runs from, or a stray
  // variable from a parent process would point the updater at someone else's file.
  const appImage = env.APPIMAGE && env.APPDIR && resolve(env.APPDIR) === resolve(root) && isAbsoluteFile(env.APPIMAGE) ? env.APPIMAGE : undefined;
  if (format === "appimage" && !appImage) format = "tarball";
  if (appImage) format = "appimage";
  // The tarball starts through its launcher (it handles systems that block the sandbox).
  const launcher = join(root, "start-linkshell");
  return { root, format, ...(appImage ? { appImage } : {}), exec: appImage ?? (existsSync(launcher) ? launcher : join(root, "linkshell-desktop")) };
}

function isAbsoluteFile(path: string): boolean {
  return path.startsWith("/") && existsSync(path);
}

/** `$XDG_DATA_HOME/LinkShell`: where an AppImage keeps the runtime its Host runs from. */
export function linuxDataDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  return join(xdg && xdg.startsWith("/") ? xdg : join(home, ".local/share"), "LinkShell");
}

/**
 * An AppImage's files vanish when its window quits, but the Host and its systemd service outlive
 * the window. So the runtime is copied to one fixed folder the CLI recognizes as this install
 * (`standaloneBundle`), refreshed whenever a different AppImage build starts. A runtime still in
 * use is renamed aside rather than deleted, and removed once no process runs from it.
 */
export async function syncAppImageRuntime(appRoot: string, base: string, log: (line: string) => void = () => {}): Promise<string> {
  const target = join(base, "runtime");
  await mkdir(base, { recursive: true, mode: 0o700 });
  const release = await lock(join(base, ".sync.lock"));
  try {
    const wanted = await readFile(join(appRoot, "standalone.json"), "utf8");
    const current = await readFile(join(target, "standalone.json"), "utf8").catch(() => undefined);
    if (current === wanted && existsSync(join(target, "runtime/node")) && existsSync(join(target, "runtime/cli/dist/cli/src/index.js"))) return target;
    const staging = join(base, `runtime.staging-${process.pid}`);
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    for (const name of RUNTIME_ENTRIES) {
      if (existsSync(join(appRoot, name))) await cp(join(appRoot, name), join(staging, name), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    }
    // The manifest last: a staging folder without it is never taken for a complete runtime.
    await rm(join(staging, "standalone.json"), { force: true });
    await writeFile(join(staging, "standalone.json"), wanted);
    if (existsSync(target)) await rename(target, join(base, `runtime.old-${Date.now()}`));
    await rename(staging, target);
    log(`[linux] runtime refreshed in ${target}`);
    return target;
  } finally {
    await release();
    await collectOldRuntimes(base, log);
  }
}

async function lock(path: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      const file = await open(path, "wx", 0o600);
      await file.writeFile(String(process.pid));
      await file.close();
      return () => rm(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number(await readFile(path, "utf8").catch(() => ""));
      if (!Number.isSafeInteger(owner) || owner <= 0 || !alive(owner)) {
        // A crashed copier's lock; a fresh one may still be being written.
        const age = await stat(path).then((s) => Date.now() - s.mtimeMs, () => Infinity);
        if (age > 2_000) { await rm(path, { force: true }); continue; }
      }
      if (Date.now() > deadline) throw new Error("another LinkShell is still copying its runtime", { cause: error });
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Folders some process still executes from (its `/proc/<pid>/exe` is inside one). */
export function runtimesInUse(folders: string[], proc = "/proc"): Set<string> {
  const used = new Set<string>();
  let pids: string[];
  try { pids = readdirSync(proc).filter((name) => /^\d+$/.test(name)); } catch { return new Set(folders); }
  for (const pid of pids) {
    let exe: string;
    try { exe = readlinkSync(join(proc, pid, "exe")); } catch { continue; }
    for (const folder of folders) if (exe.startsWith(folder + sep)) used.add(folder);
  }
  return used;
}

async function collectOldRuntimes(base: string, log: (line: string) => void): Promise<void> {
  let names: string[];
  try { names = readdirSync(base); } catch { return; }
  const old = names.filter((name) => /^runtime\.(?:old-\d+|staging-\d+)$/.test(name)).map((name) => join(base, name));
  const staging = old.filter((folder) => basename(folder).startsWith("runtime.staging-"));
  const inUse = runtimesInUse(old);
  for (const folder of old) {
    if (inUse.has(folder)) continue;
    // Another copier's staging folder is its own until that copier is gone.
    if (staging.includes(folder) && alive(Number(basename(folder).slice("runtime.staging-".length)))) continue;
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    log(`[linux] removed ${folder}`);
  }
}

/** Tells the CLI's `linkshell app` which AppImage to start (the runtime copy has no window of its own). */
export async function recordAppImage(runtimeRoot: string, appImage: string): Promise<void> {
  const file = join(runtimeRoot, "appimage");
  if (await readFile(file, "utf8").catch(() => undefined) === appImage + "\n") return;
  await writeFile(file, appImage + "\n", { mode: 0o644 });
}

/** A desktop entry's `Exec` argument, quoted as the Desktop Entry Specification asks. */
export function desktopExecArg(value: string): string {
  if (/[\0\r\n]/.test(value)) throw new Error("desktop entry values cannot contain control characters");
  const escaped = value.replace(/%/g, "%%");
  if (!/[\s"'\\><~|&;$*?#()`]/.test(escaped)) return escaped;
  return `"${escaped.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;
}

export function desktopEntry(options: { exec: string; args?: string[]; autostart?: boolean }): string {
  const command = [options.exec, ...(options.args ?? [])].map(desktopExecArg).join(" ");
  const lines = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=LinkShell",
    "GenericName=Coding agent remote",
    "Comment=Follow, steer and approve the coding agents on this computer",
    "Comment[zh_CN]=在手机和电脑上跟进、指挥和批准本机的编程智能体",
    `Exec=${command}${options.autostart ? "" : " %U"}`,
    "Icon=linkshell",
    "Terminal=false",
    "Categories=Development;Utility;",
    "StartupWMClass=linkshell",
    "StartupNotify=true",
  ];
  if (options.autostart) lines.push("X-GNOME-Autostart-enabled=true", "X-GNOME-Autostart-Delay=3");
  else lines.push("MimeType=x-scheme-handler/linkshell;");
  return lines.join("\n") + "\n";
}

export function xdgConfigDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg && xdg.startsWith("/") ? xdg : join(home, ".config");
}

/** `~/.config/autostart/linkshell.desktop`: XDG autostart, which GNOME, KDE and the rest honor. */
export function autostartPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(xdgConfigDir(env, home), "autostart", "linkshell.desktop");
}

/** Whether the autostart entry exists and starts this install (an entry for a moved AppImage does not count). */
export function linuxLoginItem(install: LinuxInstall, path = autostartPath()): boolean {
  try {
    const text = readFileSync(path, "utf8");
    if (/^X-GNOME-Autostart-enabled=false$/m.test(text) || /^Hidden=true$/m.test(text)) return false;
    return text.includes(`Exec=${desktopExecArg(install.exec)} `);
  } catch { return false; }
}

export async function setLinuxLoginItem(install: LinuxInstall, enabled: boolean, path = autostartPath()): Promise<void> {
  if (!enabled) { await rm(path, { force: true }); return; }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, desktopEntry({ exec: install.exec, args: ["--hidden"], autostart: true }), { mode: 0o644 });
}

/**
 * An AppImage has no package manager to put it in the app menu: it adds its own entry and icon to
 * the user's data folder, and points them at the file again after the file moves. The .deb ships
 * its own in /usr/share; a tarball's user runs `install-desktop-entry.sh` if they want one.
 */
export async function integrateAppImage(install: LinuxInstall, icon: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<boolean> {
  if (install.format !== "appimage" || env.LINKSHELL_DESKTOP_INTEGRATION === "0") return false;
  const xdg = env.XDG_DATA_HOME?.trim();
  const data = xdg && xdg.startsWith("/") ? xdg : join(home, ".local/share");
  const entry = join(data, "applications", "linkshell.desktop");
  const wanted = desktopEntry({ exec: install.exec });
  const iconTarget = join(data, "icons/hicolor/256x256/apps/linkshell.png");
  let changed = false;
  if (await readFile(entry, "utf8").catch(() => undefined) !== wanted) {
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(entry, wanted, { mode: 0o644 });
    changed = true;
  }
  if (existsSync(icon) && !existsSync(iconTarget)) {
    await mkdir(dirname(iconTarget), { recursive: true });
    await cp(icon, iconTarget);
    changed = true;
  }
  // A stale autostart entry would start an AppImage that is no longer there.
  const autostart = autostartPath(env, home);
  const startup = await readFile(autostart, "utf8").catch(() => undefined);
  if (startup && /\.AppImage/i.test(startup) && !linuxLoginItem(install, autostart)) await setLinuxLoginItem(install, true, autostart);
  return changed;
}
