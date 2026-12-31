import { execFileSync } from "node:child_process";

const SESSION_KEYS = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP"] as const;

function showUserEnvironment(env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync("systemctl", ["--user", "show-environment"], { env, encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

/**
 * A Host started as a service before anyone signed in (linger) has no display variables, so it
 * sees a headless computer for as long as it runs. The desktop session hands them to the user's
 * systemd once it starts: they are taken from there. Returns true when a display was just found.
 */
export function adoptDesktopSession(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  query: (env: NodeJS.ProcessEnv) => string = showUserEnvironment,
): boolean {
  if (platform !== "linux" || env.DISPLAY || env.WAYLAND_DISPLAY) return false;
  const found = new Map<string, string>();
  for (const line of query(env).split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) found.set(line.slice(0, at), line.slice(at + 1));
  }
  if (!found.get("DISPLAY") && !found.get("WAYLAND_DISPLAY")) return false;
  for (const key of SESSION_KEYS) {
    const value = found.get(key);
    // A service's own XDG_SESSION_TYPE is "unspecified"; the desktop's replaces it.
    if (value) env[key] = value;
  }
  return true;
}
