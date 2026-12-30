// Builds LinkShell for Linux on Linux, for the machine's own architecture (node-pty and sharp
// are this machine's builds): one staged folder, packed three ways into artifacts/:
//   LinkShell-<v>-linux-<arch>.AppImage   self-contained, updates itself
//   linkshell_<v>_<deb-arch>.deb           /opt/LinkShell, the sandbox kept with an AppArmor profile
//   LinkShell-<v>-linux-<arch>.tar.gz      unpack anywhere
// each with a .sha256 beside it.
//
//   pnpm --filter @linkshell/linux-desktop build:standalone [--skip-build] [--screen <linkshell-screen>]
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPIMAGE_TOOLS, ARCHES, ELECTRON_SKIPPED, LOCALES, RELEASE_GLIBC, compareGlibc, neededGlibc, debControl, desktopEntry, isRuntimePath, linuxArtifactNames, normalizeLinuxArch } from './layout.mjs';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(app, '../../..');
const desktop = join(root, 'apps/desktop');
const resources = join(app, 'resources');
const argv = process.argv.slice(2);
const option = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1); };

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status})`);
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The newest glibc any native file of the bundle needs: what the .deb depends on. */
function bundleGlibc(bundle) {
  let newest = '2.31';
  (function visit(path) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) { for (const name of readdirSync(path)) visit(join(path, name)); return; }
    if (!stat.isFile() || stat.size < 4) return;
    const bytes = readFileSync(path);
    if (bytes.readUInt32BE(0) !== 0x7f454c46) return;
    const needed = neededGlibc(bytes);
    if (needed && compareGlibc(needed, newest) > 0) {
      newest = needed;
      if (compareGlibc(needed, RELEASE_GLIBC) > 0) console.warn(`[package] ${relative(bundle, path)} needs glibc ${needed}`);
    }
  })(bundle);
  return newest;
}

/** A pinned download, cached in build/ and checked before every use. */
export async function pinned(tool, arch) {
  const entry = APPIMAGE_TOOLS[tool][arch];
  const file = join(app, 'build', `${tool}-${APPIMAGE_TOOLS[tool].version}`, entry.name);
  if (!existsSync(file) || sha256(file) !== entry.sha256) {
    const response = await fetch(APPIMAGE_TOOLS[tool].url(entry.name));
    if (!response.ok) throw new Error(`${entry.name} download failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error(`${entry.name} checksum mismatch`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o755 });
  }
  chmodSync(file, 0o755);
  return file;
}

/** The ELF machine field, so an x64 helper never lands in an arm64 build. */
function assertElf(file, arch) {
  const header = readFileSync(file).subarray(0, 20);
  if (header.readUInt32BE(0) !== 0x7f454c46) throw new Error(`${file} is not an ELF binary`);
  if (header.readUInt16LE(18) !== ARCHES[arch].elf) throw new Error(`${file} is not a ${arch} binary`);
}

function screenBinary(arch) {
  const candidates = [
    option('--screen'),
    process.env.LINKSHELL_LINUX_SCREEN_BINARY,
    // CI stages its glibc-checked build here (scripts/stage-linux-packages.mjs).
    join(root, `apps/linux/${arch}/bin/linkshell-screen`),
    join(root, 'apps/linux/screen/target/release/linkshell-screen'),
  ].filter(Boolean);
  const found = candidates.find((file) => existsSync(file));
  if (found) return found;
  run('cargo', ['build', '--release', '--manifest-path', 'apps/linux/screen/Cargo.toml', '--bin', 'linkshell-screen']);
  return join(root, 'apps/linux/screen/target/release/linkshell-screen');
}

function pruneRuntime(cli, arch) {
  const top = resolve(cli);
  (function visit(directory) {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (!isRuntimePath(relative(top, path), arch) || stat.isSymbolicLink()) {
        if (!resolve(path).startsWith(top + sep)) throw new Error(`Outside staged runtime: ${path}`);
        rmSync(path, { recursive: true, force: true });
      } else if (stat.isDirectory()) visit(path);
    }
  })(top);
}

function dirSizeKb(path) {
  let total = 0;
  (function visit(p) {
    const stat = lstatSync(p);
    if (stat.isDirectory()) for (const name of readdirSync(p)) visit(join(p, name));
    else total += stat.size;
  })(path);
  return Math.ceil(total / 1024);
}

function writeChecksum(file) {
  writeFileSync(`${file}.sha256`, `${sha256(file)}  ${relative(dirname(file), file)}\n`);
}

function setFormat(bundle, manifest, format) {
  writeFileSync(join(bundle, 'standalone.json'), JSON.stringify({ ...manifest, format }, null, 2) + '\n');
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Package on Linux.');
  const arch = normalizeLinuxArch(option('--arch') ?? process.arch);
  if (arch !== process.arch) throw new Error(`Package ${arch} on ${arch}: node-pty and sharp are this machine's (${process.arch}) builds.`);
  const version = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'))).version;
  const names = linuxArtifactNames(version, arch);
  const artifacts = join(root, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const scratch = mkdtempSync(join(artifacts, `linux-stage-${arch}-`));
  const bundle = join(scratch, 'LinkShell');
  const runtime = join(bundle, 'runtime');
  const cli = join(runtime, 'cli');
  const pnpm = process.env.npm_execpath;
  if (!pnpm || !/pnpm\.(?:c?js)$/.test(pnpm)) throw new Error('Run through pnpm: pnpm --filter @linkshell/linux-desktop build:standalone');

  if (!argv.includes('--skip-build')) {
    const desktopUiEnv = process.env.LINKSHELL_LUMA_EYE === '0' ? process.env : {
      ...process.env,
      VITE_LUMA_EYE_URL: process.env.VITE_LUMA_EYE_URL || 'https://eye.itool.tech',
      VITE_LUMA_EYE_KEY: process.env.VITE_LUMA_EYE_KEY || 'pk_linkshell-deskto_112ba9fef0e259d2',
      VITE_LUMA_EYE_PROJECT: process.env.VITE_LUMA_EYE_PROJECT || 'linkshell-desktop',
      VITE_GIT_SHA: process.env.VITE_GIT_SHA || version,
    };
    run(process.execPath, [pnpm, '-r', '--filter', './packages/*', 'build']);
    run(process.execPath, [pnpm, '--filter', '@linkshell/gateway', 'build:web']);
    run(process.execPath, [pnpm, '--filter', '@linkshell/desktop-ui', 'build'], { env: desktopUiEnv });
    run(process.execPath, [pnpm, '--filter', '@linkshell/desktop', 'exec', 'tsc', '-p', 'tsconfig.json']);
  }
  if (!existsSync(join(desktop, 'dist/main/main.js'))) throw new Error('Compile apps/desktop first.');
  if (!existsSync(join(root, 'apps/desktop-ui/dist/index.html'))) throw new Error('Build apps/desktop-ui first.');

  // A flat node_modules: no pnpm links to break when the AppImage's runtime is copied out of its mount.
  const deployed = join(scratch, 'deployed');
  run(process.execPath, [pnpm, '--config.node-linker=hoisted', '--config.allow-unused-patches=true', '--filter', 'linkshell-cli', '--prod', 'deploy', '--legacy', deployed]);
  mkdirSync(runtime, { recursive: true });
  cpSync(deployed, cli, { recursive: true, verbatimSymlinks: true });
  rmSync(deployed, { recursive: true, force: true });
  for (const name of ['cli', 'host', 'gateway', 'wire']) {
    const target = name === 'cli' ? cli : join(cli, 'node_modules/@linkshell', name);
    rmSync(join(target, 'dist'), { recursive: true, force: true });
    cpSync(join(root, 'packages', name, 'dist'), join(target, 'dist'), { recursive: true });
  }
  pruneRuntime(cli, arch);
  if (!existsSync(join(cli, 'node_modules/@linkshell/gateway/web-client/index.html'))) throw new Error('Packaged gateway is missing its browser client.');
  if (!existsSync(join(cli, 'node_modules/node-pty/build/Release/pty.node'))) throw new Error('node-pty was not built for this machine.');

  cpSync(process.execPath, join(runtime, 'node'));
  chmodSync(join(runtime, 'node'), 0o755);
  const nodeLicense = join(artifacts, `node-${process.versions.node}-LICENSE.txt`);
  if (!existsSync(nodeLicense)) {
    const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/v${process.versions.node}/LICENSE`);
    if (!response.ok) throw new Error(`Cannot fetch bundled Node license: ${response.status}`);
    writeFileSync(nodeLicense, await response.text());
  }
  cpSync(nodeLicense, join(runtime, 'NODE-LICENSE.txt'));

  const screen = screenBinary(arch);
  assertElf(screen, arch);
  cpSync(screen, join(bundle, 'linkshell-screen'));
  chmodSync(join(bundle, 'linkshell-screen'), 0o755);

  // The window: Electron renamed, apps/desktop's compiled main and preload as resources/app.
  const electron = execFileSync(process.execPath, [join(desktop, 'scripts/electron-dist.mjs'), arch, 'linux'], { encoding: 'utf8' }).trim();
  for (const entry of readdirSync(electron)) if (!ELECTRON_SKIPPED.has(entry)) cpSync(join(electron, entry), join(bundle, entry), { recursive: true });
  cpSync(join(electron, 'electron'), join(bundle, 'linkshell-desktop'));
  chmodSync(join(bundle, 'linkshell-desktop'), 0o755);
  cpSync(join(electron, 'LICENSE'), join(bundle, 'ELECTRON-LICENSE.txt'));
  mkdirSync(join(bundle, 'locales'));
  for (const name of LOCALES) cpSync(join(electron, 'locales', name), join(bundle, 'locales', name));
  const appDir = join(bundle, 'resources/app');
  mkdirSync(appDir, { recursive: true });
  cpSync(join(desktop, 'dist'), join(appDir, 'dist'), { recursive: true });
  cpSync(join(desktop, 'assets'), join(appDir, 'assets'), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
  // desktopName: the Wayland app id and X11 WM_CLASS the desktop matches to linkshell.desktop.
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'linkshell', productName: 'LinkShell', desktopName: 'linkshell.desktop', version, type: pkg.type, main: pkg.main, private: true }, null, 2));
  cpSync(join(resources, 'apparmor-profile'), join(bundle, 'resources/apparmor-profile'));
  cpSync(join(root, 'apps/desktop-ui/dist'), join(bundle, 'workspace'), { recursive: true });

  for (const name of ['linkshell', 'start-linkshell', 'install-desktop-entry.sh']) {
    cpSync(join(resources, name), join(bundle, name));
    chmodSync(join(bundle, name), 0o755);
  }
  cpSync(join(desktop, 'assets/icon.png'), join(bundle, 'linkshell.png'));
  cpSync(join(root, 'LICENSE'), join(bundle, 'LICENSE'));
  const commit = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim() || 'unknown';
  // `build` tells two builds of one version apart: an AppImage refreshes its runtime copy when it changes.
  const manifest = { version, nodeVersion: process.versions.node, platform: 'linux', arch, build: `${commit}-${Date.now()}` };

  run('chmod', ['-R', 'u=rwX,go=rX', bundle]);
  const glibc = bundleGlibc(bundle);
  if (argv.includes('--check-glibc') && compareGlibc(glibc, RELEASE_GLIBC) > 0) {
    throw new Error(`The bundle needs glibc ${glibc}; a release must build on a system with ${RELEASE_GLIBC} or older (ubuntu-22.04).`);
  }
  setFormat(bundle, manifest, 'tarball');
  writeFileSync(join(bundle, 'linkshell.desktop'), desktopEntry(join(bundle, 'start-linkshell')));
  run(join(runtime, 'node'), [join(cli, 'dist/cli/src/index.js'), '--version'], { env: { ...process.env, LINKSHELL_HOME: join(scratch, 'home') } });

  // Tarball: one top folder; its desktop entry is written by install-desktop-entry.sh where it lands.
  const tarball = join(artifacts, names.tarball);
  rmSync(tarball, { force: true });
  run('tar', ['-C', scratch, '--owner=0', '--group=0', '--numeric-owner', `--transform=s,^LinkShell,${names.tarballFolder},`, '-czf', tarball, 'LinkShell']);

  // AppImage: the same folder as its AppDir, with AppRun, the entry and the icon at its root.
  setFormat(bundle, manifest, 'appimage');
  cpSync(join(resources, 'start-linkshell'), join(bundle, 'AppRun'));
  chmodSync(join(bundle, 'AppRun'), 0o755);
  writeFileSync(join(bundle, 'linkshell.desktop'), desktopEntry('linkshell-desktop'));
  cpSync(join(bundle, 'linkshell.png'), join(bundle, '.DirIcon'));
  const appImage = join(artifacts, names.appImage);
  rmSync(appImage, { force: true });
  run(await pinned('appimagetool', arch), ['--no-appstream', '--runtime-file', await pinned('runtime', arch), bundle, appImage], {
    // Runs without FUSE (CI containers have none): the tool unpacks itself and runs from there.
    env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1', ARCH: ARCHES[arch].appimage, NO_STRIP: '1' },
  });
  chmodSync(appImage, 0o755);
  for (const name of ['AppRun', '.DirIcon']) rmSync(join(bundle, name), { force: true });

  // .deb: /opt/LinkShell, the menu entry, the icon and a command for the window.
  setFormat(bundle, manifest, 'deb');
  writeFileSync(join(bundle, 'linkshell.desktop'), desktopEntry('/opt/LinkShell/linkshell-desktop'));
  const debRoot = join(scratch, 'deb');
  mkdirSync(join(debRoot, 'opt'), { recursive: true });
  renameSync(bundle, join(debRoot, 'opt/LinkShell'));
  // The .deb keeps the sandbox: its entry starts the binary itself.
  for (const name of ['install-desktop-entry.sh', 'start-linkshell']) rmSync(join(debRoot, 'opt/LinkShell', name));
  mkdirSync(join(debRoot, 'usr/share/applications'), { recursive: true });
  cpSync(join(debRoot, 'opt/LinkShell/linkshell.desktop'), join(debRoot, 'usr/share/applications/linkshell.desktop'));
  mkdirSync(join(debRoot, 'usr/share/icons/hicolor/256x256/apps'), { recursive: true });
  cpSync(join(debRoot, 'opt/LinkShell/linkshell.png'), join(debRoot, 'usr/share/icons/hicolor/256x256/apps/linkshell.png'));
  mkdirSync(join(debRoot, 'usr/bin'), { recursive: true });
  run('ln', ['-s', '/opt/LinkShell/linkshell-desktop', join(debRoot, 'usr/bin/linkshell-desktop')]);
  const control = join(debRoot, 'DEBIAN');
  mkdirSync(control);
  writeFileSync(join(control, 'control'), debControl({ version, arch, installedSizeKb: dirSizeKb(join(debRoot, 'opt')), glibc }));
  for (const name of ['postinst', 'postrm']) { cpSync(join(resources, name), join(control, name)); chmodSync(join(control, name), 0o755); }
  // Whatever the builder's umask: nothing under /opt or /usr is group-writable.
  run('chmod', ['-R', 'u=rwX,go=rX', debRoot]);
  const deb = join(artifacts, names.deb);
  rmSync(deb, { force: true });
  // xz rather than dpkg's newer zstd default: Debian 11 and Ubuntu 20.04's dpkg can't read zstd.
  run('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', debRoot, deb]);

  for (const file of [appImage, deb, tarball]) writeChecksum(file);
  const report = Object.fromEntries([appImage, deb, tarball].map((file) => [relative(artifacts, file), `${(statSync(file).size / 1048576).toFixed(1)} MB`]));
  console.log(`Linux (${arch}) packages:\n${JSON.stringify(report, null, 2)}\nStaging: ${scratch}`);
  if (!argv.includes('--keep-stage')) rmSync(scratch, { recursive: true, force: true });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
