import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  autostartPath, desktopEntry, detectLinuxInstall, integrateAppImage, linuxLoginItem, recordAppImage,
  runtimesInUse, setLinuxLoginItem, syncAppImageRuntime,
} from "../dist/main/linux-install.js";
import { parseLinuxProbe } from "../dist/main/linux-screen.js";
import { linuxRelease, replaceAppImage } from "../dist/main/linux-update.js";

const temp = () => mkdtemp(join(tmpdir(), "linkshell-linux-test-"));

async function install(root, build = "a", format = "appimage") {
  await mkdir(join(root, "runtime/cli/dist/cli/src"), { recursive: true });
  await writeFile(join(root, "standalone.json"), JSON.stringify({ format, build }));
  await writeFile(join(root, "linkshell-desktop"), "x");
  await writeFile(join(root, "linkshell-screen"), build);
  await writeFile(join(root, "linkshell"), "cli");
  await writeFile(join(root, "runtime/node"), "node");
  await writeFile(join(root, "runtime/cli/dist/cli/src/index.js"), build);
  return root;
}

test("an install is an AppImage only when APPDIR is the folder this code runs from", async () => {
  const root = await install(await temp());
  const file = join(root, "LinkShell.AppImage");
  await writeFile(file, "image");
  assert.equal(detectLinuxInstall(root, { APPIMAGE: file, APPDIR: root }).format, "appimage");
  assert.equal(detectLinuxInstall(root, { APPIMAGE: file, APPDIR: "/somewhere/else" }).format, "tarball");
  assert.equal(detectLinuxInstall(root, {}).appImage, undefined);
  assert.equal(detectLinuxInstall(await temp(), {}), undefined);
});

test("the runtime copy follows the AppImage's build and keeps what a process still runs", async () => {
  const base = await temp();
  const root = await install(await temp(), "one");
  const target = await syncAppImageRuntime(root, base);
  assert.equal(await readFile(join(target, "linkshell-screen"), "utf8"), "one");
  // The same build is not copied again.
  await writeFile(join(target, "marker"), "kept");
  await syncAppImageRuntime(root, base);
  assert.equal(await readFile(join(target, "marker"), "utf8"), "kept");
  await install(root, "two");
  await syncAppImageRuntime(root, base);
  assert.equal(await readFile(join(target, "linkshell-screen"), "utf8"), "two");
  assert.deepEqual((await readdir(base)).filter((name) => name.startsWith("runtime")), ["runtime"]);
});

test("a folder a process runs from counts as in use", () => {
  const folder = process.execPath.slice(0, process.execPath.lastIndexOf("/"));
  assert.ok(runtimesInUse([folder]).has(folder));
});

test("start at sign-in writes an XDG autostart entry for this install only", async () => {
  const home = await temp();
  const path = autostartPath({}, home);
  const appImage = { root: "/mnt", format: "appimage", exec: "/home/a b/LinkShell.AppImage" };
  await setLinuxLoginItem(appImage, true, path);
  assert.match(await readFile(path, "utf8"), /Exec="\/home\/a b\/LinkShell\.AppImage" --hidden\n/);
  assert.equal(linuxLoginItem(appImage, path), true);
  assert.equal(linuxLoginItem({ ...appImage, exec: "/elsewhere.AppImage" }, path), false);
  await setLinuxLoginItem(appImage, false, path);
  assert.equal(linuxLoginItem(appImage, path), false);
});

test("an AppImage adds itself to the menu and follows the file when it moves", async () => {
  const home = await temp();
  const icon = join(home, "icon.png");
  await writeFile(icon, "png");
  const first = { root: "/mnt", format: "appimage", exec: join(home, "A.AppImage") };
  assert.equal(await integrateAppImage(first, icon, {}, home), true);
  assert.equal(await integrateAppImage(first, icon, {}, home), false);
  await setLinuxLoginItem(first, true, autostartPath({}, home));
  const moved = { ...first, exec: join(home, "B.AppImage") };
  await integrateAppImage(moved, icon, {}, home);
  assert.equal(await readFile(join(home, ".local/share/applications/linkshell.desktop"), "utf8"), desktopEntry({ exec: moved.exec }));
  assert.equal(linuxLoginItem(moved, autostartPath({}, home)), true);
  await recordAppImage(home, moved.exec);
  assert.equal(await readFile(join(home, "appimage"), "utf8"), moved.exec + "\n");
});

test("only this project's AppImage with its checksum is an update", () => {
  const release = (version, arch = "x64") => {
    const name = `LinkShell-${version}-linux-${arch}.AppImage`;
    const url = `https://github.com/LiuTianjie/LinkShell/releases/download/desktop-v${version}/${name}`;
    return { tag_name: `desktop-v${version}`, assets: [{ name, size: 10, browser_download_url: url }, { name: name + ".sha256", browser_download_url: url + ".sha256" }] };
  };
  const foreign = release("9.0.0");
  foreign.assets[0].browser_download_url = "https://example.com/x.AppImage";
  assert.equal(linuxRelease([release("1.0.0"), release("1.2.0"), foreign], false, "x64").version, "1.2.0");
  assert.equal(linuxRelease([release("1.2.0")], false, "arm64"), undefined);
});

test("replacing an AppImage is one rename, executable, and fails whole", async () => {
  const folder = await temp();
  const target = join(folder, "LinkShell.AppImage"), download = join(folder, "download");
  await writeFile(target, "old");
  await writeFile(download, "new");
  await replaceAppImage(download, target);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.equal((await stat(target)).mode & 0o111, 0o111);
  await assert.rejects(replaceAppImage(join(folder, "missing"), target));
  assert.equal(await readFile(target, "utf8"), "new");
  assert.deepEqual((await readdir(folder)).sort(), ["LinkShell.AppImage", "download"]);
  if (process.getuid() !== 0) {
    await chmod(folder, 0o500);
    await assert.rejects(replaceAppImage(download, target), (error) => error.code === "appImageNotWritable");
    await chmod(folder, 0o700);
  }
  await rm(folder, { recursive: true });
});

test("the screen probe reads as hardware only for a GPU encoder", () => {
  const probe = (encoder, video = true) => parseLinuxProbe(`libva info: noise\n${JSON.stringify({ t: "status", video, encoder, captureBackend: "x11-shm" })}\n`, { DISPLAY: ":0" });
  assert.equal(probe("nvenc").hardware, true);
  assert.equal(probe("vaapi").hardware, true);
  assert.equal(probe("x264").hardware, false);
  assert.equal(probe("nvenc", false).encoder, undefined);
  assert.deepEqual(parseLinuxProbe("garbage", {}), { session: "none", hardware: false });
});
