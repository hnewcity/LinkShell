import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, copyFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { desktopError } from "./errors.js";
import { fetchReleases, releaseAsset, type Fetch, type WindowsRelease } from "./windows-update.js";

type LinuxArch = "x64" | "arm64";

/** The AppImage on this project's release for `arch`; the .deb and the tarball have the same version. */
export function linuxAppImageName(version: string, arch: LinuxArch): string {
  return `LinkShell-${version}-linux-${arch}.AppImage`;
}

export function linuxRelease(releases: unknown, beta: boolean, arch: LinuxArch = "x64"): WindowsRelease | undefined {
  return releaseAsset(releases, beta, (version) => linuxAppImageName(version, arch));
}

export async function checkLinuxRelease(fetch: Fetch, beta: boolean, arch: LinuxArch = "x64"): Promise<WindowsRelease | undefined> {
  return linuxRelease(await fetchReleases(fetch), beta, arch);
}

/** Where a .deb or tarball user gets the new version by hand. */
export function linuxReleasePage(version: string): string {
  return `https://github.com/LiuTianjie/LinkShell/releases/tag/desktop-v${encodeURIComponent(version)}`;
}

/**
 * Puts a downloaded, verified AppImage in place of the running one. The copy goes beside the
 * target first, so the final step is one rename on the same filesystem: the old file's inode stays
 * mounted for the window still running from it, and a crash midway leaves the old file whole.
 */
export async function replaceAppImage(downloaded: string, target: string): Promise<void> {
  const folder = dirname(target);
  try { await access(folder, constants.W_OK); }
  catch { throw desktopError("appImageNotWritable", "AppImage 所在文件夹不可写。请把它移到可写的位置（例如 ~/Applications）后重试，或手动下载新版本。", { detail: folder }); }
  const staged = join(folder, `.${basename(target)}.update-${process.pid}`);
  try {
    await copyFile(downloaded, staged);
    await chmod(staged, 0o755);
    await rename(staged, target);
  } catch (error) {
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Starts `appImage` once `pid` has exited. The window holds the single-instance lock until it
 * quits, so the new one must not start earlier. Values reach the shell as positional parameters,
 * never as part of the script.
 */
export function relaunchAfterExit(pid: number, appImage: string, args: string[], env: NodeJS.ProcessEnv): void {
  const script = 'pid="$1"; shift; i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i+1)); done; exec "$@"';
  const cleaned = { ...env };
  // The new AppImage sets its own; the old mount's would point it at a folder that is gone.
  for (const key of ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "ELECTRON_RUN_AS_NODE"]) delete cleaned[key];
  const child = spawn("/bin/sh", ["-c", script, "linkshell-relaunch", String(pid), appImage, ...args], { detached: true, stdio: "ignore", env: cleaned, cwd: "/" });
  child.unref();
}
