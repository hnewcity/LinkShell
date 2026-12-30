import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { linuxDesktopExecutable, standaloneBundle } from "../src/utils/standalone.js";

const temp = realpathSync(mkdtempSync(join(tmpdir(), "linkshell-linux-bundle-")));
afterEach(() => rmSync(temp, { recursive: true, force: true }));

it.runIf(process.platform === "linux")("recognizes a Linux install and finds what opens its window", () => {
  const entry = join(temp, "runtime/cli/dist/cli/src/index.js");
  mkdirSync(join(temp, "runtime/cli/dist/cli/src"), { recursive: true });
  writeFileSync(entry, "");
  writeFileSync(join(temp, "standalone.json"), "{}");
  expect(standaloneBundle(entry)).toBeUndefined();
  writeFileSync(join(temp, "runtime/node"), "");
  expect(standaloneBundle(entry)).toBe(temp);

  // An AppImage's runtime copy has no window of its own.
  const image = join(temp, "LinkShell.AppImage");
  writeFileSync(image, "");
  writeFileSync(join(temp, "appimage"), image + "\n");
  expect(linuxDesktopExecutable(temp)).toBe(image);
  writeFileSync(join(temp, "linkshell-desktop"), "");
  writeFileSync(join(temp, "start-linkshell"), "");
  expect(linuxDesktopExecutable(temp)).toBe(join(temp, "start-linkshell"));
});
