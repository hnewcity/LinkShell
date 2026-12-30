import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { LinuxScreenStatus } from "./ipc-contract.js";

/** The session this window runs in, as the Host's screen helper will see it. */
export function linuxSession(env: NodeJS.ProcessEnv = process.env): LinuxScreenStatus["session"] {
  if (env.XDG_SESSION_TYPE === "wayland" || env.WAYLAND_DISPLAY) return "wayland";
  if (env.XDG_SESSION_TYPE === "x11" || env.DISPLAY) return "x11";
  return "none";
}

/** `linkshell-screen --probe`'s status line, reduced to what the settings page shows. */
export function parseLinuxProbe(output: string, env: NodeJS.ProcessEnv = process.env): LinuxScreenStatus {
  const base: LinuxScreenStatus = { session: linuxSession(env), hardware: false, ...(env.XDG_CURRENT_DESKTOP ? { desktop: env.XDG_CURRENT_DESKTOP } : {}) };
  // libva prints its own lines before the JSON; the status is the last JSON object.
  const line = output.split("\n").reverse().find((entry) => entry.trim().startsWith("{"));
  if (!line) return base;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(line) as Record<string, unknown>; } catch { return base; }
  const text = (key: string) => (typeof raw[key] === "string" && raw[key] ? (raw[key] as string) : undefined);
  const encoder = raw.video === true ? text("encoder") : undefined;
  const status: LinuxScreenStatus = { ...base, hardware: encoder === "nvenc" || encoder === "vaapi" };
  const captureBackend = text("captureBackend"), inputBackend = text("inputBackend"), adapter = text("adapter");
  if (captureBackend) status.captureBackend = captureBackend;
  if (inputBackend) status.inputBackend = inputBackend;
  if (encoder) status.encoder = encoder;
  if (adapter) status.adapter = adapter;
  if (typeof raw.hevc === "boolean") status.hevc = raw.hevc;
  if (typeof raw.audio === "boolean") status.audio = raw.audio;
  return status;
}

let cached: { at: number; helper: string | undefined; value: Promise<LinuxScreenStatus> } | undefined;

/**
 * What screen sharing will use on this Linux computer. The probe opens the encoders (a GPU context
 * each), so a result is reused for 30 seconds: the settings page asks on every visit.
 */
export function probeLinuxScreen(helper: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<LinuxScreenStatus> {
  if (cached && cached.helper === helper && Date.now() - cached.at < 30_000) return cached.value;
  const value = new Promise<LinuxScreenStatus>((resolve) => {
    if (!helper || !existsSync(helper)) { resolve({ session: linuxSession(env), hardware: false, helperMissing: true }); return; }
    execFile(helper, ["--probe"], { timeout: 15_000, maxBuffer: 256 * 1024, env }, (_error, stdout, stderr) => {
      resolve(parseLinuxProbe(`${stderr ?? ""}\n${stdout ?? ""}`, env));
    });
  });
  cached = { at: Date.now(), helper, value };
  return value;
}
