import { describe, expect, it } from "vitest";
import { adoptDesktopSession } from "../src/linux-session.js";

const session = "PATH=/x\nWAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_SESSION_TYPE=wayland\n";

describe("adoptDesktopSession", () => {
  it("takes the display from the user's systemd when the Host has none", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", XDG_SESSION_TYPE: "unspecified" };
    expect(adoptDesktopSession(env, "linux", () => session)).toBe(true);
    expect(env).toEqual({ PATH: "/usr/bin", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", XDG_SESSION_TYPE: "wayland" });
  });

  it("leaves a Host that already has a display, and a headless computer, alone", () => {
    const own: NodeJS.ProcessEnv = { DISPLAY: ":99" };
    expect(adoptDesktopSession(own, "linux", () => session)).toBe(false);
    expect(own).toEqual({ DISPLAY: ":99" });
    const headless: NodeJS.ProcessEnv = {};
    expect(adoptDesktopSession(headless, "linux", () => "PATH=/x\n")).toBe(false);
    expect(headless).toEqual({});
    expect(adoptDesktopSession({}, "darwin", () => session)).toBe(false);
  });
});
