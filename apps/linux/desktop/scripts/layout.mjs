// What a Linux build is made of: names, what the runtime keeps, the .deb's control file and the
// desktop entries. Pure, so the tests read them without building anything.
import { basename } from 'node:path';

export const ARCHES = { x64: { appimage: 'x86_64', deb: 'amd64', elf: 0x3e }, arm64: { appimage: 'aarch64', deb: 'arm64', elf: 0xb7 } };

export function normalizeLinuxArch(arch = process.arch) {
  if (arch !== 'x64' && arch !== 'arm64') throw new Error(`Unsupported Linux architecture: ${arch}`);
  return arch;
}

export function linuxArtifactNames(version, arch) {
  const target = normalizeLinuxArch(arch);
  return {
    arch: target,
    appImage: `LinkShell-${version}-linux-${target}.AppImage`,
    tarball: `LinkShell-${version}-linux-${target}.tar.gz`,
    tarballFolder: `LinkShell-${version}-linux-${target}`,
    deb: `linkshell_${version}_${ARCHES[target].deb}.deb`,
  };
}

// appimagetool and the static type2 runtime (no libfuse2 needed on the user's system), pinned.
export const APPIMAGE_TOOLS = {
  appimagetool: {
    version: '1.9.1',
    x64: { name: 'appimagetool-x86_64.AppImage', sha256: 'ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0' },
    arm64: { name: 'appimagetool-aarch64.AppImage', sha256: 'f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158' },
    url: (name) => `https://github.com/AppImage/appimagetool/releases/download/1.9.1/${name}`,
  },
  runtime: {
    version: '20251108',
    x64: { name: 'runtime-x86_64', sha256: '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d' },
    arm64: { name: 'runtime-aarch64', sha256: '00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444' },
    url: (name) => `https://github.com/AppImage/type2-runtime/releases/download/20251108/${name}`,
  },
};

/** Chromium's strings for the languages the UI is in. */
export const LOCALES = ['en-US.pak', 'zh-CN.pak', 'zh-TW.pak', 'ja.pak'];
/** Files of the Electron folder that are not the app's: its sample app and its version note. */
export const ELECTRON_SKIPPED = new Set(['electron', 'resources', 'locales', 'LICENSE', 'version']);

/** Dependencies the Linux runtime does not ship. */
export function isRuntimeDependency(name, arch) {
  const target = normalizeLinuxArch(arch);
  // linkshell-screen sits at the install's root; the Host finds it through LINKSHELL_APP_BUNDLE.
  if (/^@linkshell\/(?:mac|linux-(?:x64|arm64)|windows)$/.test(name)) return false;
  // Each is a whole Claude Code binary (about 300 MB); the Host runs the user's own agents.
  if (/^@anthropic-ai\/claude-agent-sdk-(?:darwin|linux|win32)-/.test(name)) return false;
  if (/^@img\/sharp-(?:libvips-)?(?:darwin|linux|linuxmusl|freebsd|openbsd|win32|wasm32)-/.test(name)) return name.endsWith(`-linux-${target}`);
  return true;
}

export function isRuntimePath(path, arch) {
  const target = normalizeLinuxArch(arch);
  const normalized = path.replaceAll('\\', '/');
  for (const [, name] of normalized.matchAll(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/g)) if (!isRuntimeDependency(name, target)) return false;
  if (/(?:^|\/)node_modules\/\.bin(?:\/|$)/.test(normalized)) return false;
  if (/(?:^|\/)node_modules\/node-pty\/(?:src|deps|third_party|scripts|typings|prebuilds|build\/Debug)(?:\/|$)/.test(normalized)) return false;
  if (/(?:^|\/)node_modules\/node-pty\/build\/Release\/(?:obj\.target|\.deps)(?:\/|$)/.test(normalized)) return false;
  return /license|notice|copying|copyright/i.test(basename(normalized)) ||
    !/(?:\.map|\.d\.(?:ts|mts|cts)|\.tsbuildinfo)$/i.test(normalized);
}

/** The oldest glibc a release may ask for: Ubuntu 22.04's, which Debian 12 and RHEL 10 also meet. */
export const RELEASE_GLIBC = '2.35';

export function compareGlibc(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1];
}

/** The newest `GLIBC_x.y` symbol version an ELF file names, or undefined. */
export function neededGlibc(bytes) {
  let newest;
  for (const [, version] of bytes.toString('latin1').matchAll(/GLIBC_(\d+\.\d+)/g)) {
    if (!newest || compareGlibc(version, newest) > 0) newest = version;
  }
  return newest;
}

/** The Desktop Entry Specification's quoting for one `Exec` argument. */
export function desktopExecArg(value) {
  if (/[\0\r\n]/.test(value)) throw new Error('desktop entry values cannot contain control characters');
  const escaped = value.replace(/%/g, '%%');
  if (!/[\s"'\\><~|&;$*?#()`]/.test(escaped)) return escaped;
  return `"${escaped.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;
}

/** Must say what apps/desktop/src/main/linux-install.ts `desktopEntry` says. */
export function desktopEntry(exec) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=LinkShell',
    'GenericName=Coding agent remote',
    'Comment=Follow, steer and approve the coding agents on this computer',
    'Comment[zh_CN]=在手机和电脑上跟进、指挥和批准本机的编程智能体',
    `Exec=${desktopExecArg(exec)} %U`,
    'Icon=linkshell',
    'Terminal=false',
    'Categories=Development;Utility;',
    'StartupWMClass=linkshell',
    'StartupNotify=true',
    'MimeType=x-scheme-handler/linkshell;',
  ].join('\n') + '\n';
}

/**
 * The .deb's control file. Electron's own libraries, as Chrome's and VS Code's packages name
 * them; Ubuntu's t64 packages provide the old names. What linkshell-screen opens at run time
 * (PipeWire, VA-API, libx264) is only recommended: without it the Host falls back.
 */
export function debControl({ version, arch, installedSizeKb, glibc = RELEASE_GLIBC }) {
  const target = normalizeLinuxArch(arch);
  return [
    'Package: linkshell',
    `Version: ${version}`,
    `Architecture: ${ARCHES[target].deb}`,
    'Maintainer: LinkShell Contributors <https://github.com/LiuTianjie/LinkShell/issues>',
    `Installed-Size: ${installedSizeKb}`,
    `Depends: libc6 (>= ${glibc}), libasound2 (>= 1.0.17), libatk-bridge2.0-0, libatk1.0-0, libatspi2.0-0, libcairo2, libcups2, libdbus-1-3, libdrm2, libexpat1, libgbm1, libglib2.0-0, libgtk-3-0, libnspr4, libnss3 (>= 2:3.26), libpango-1.0-0, libx11-6, libxcb1, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2, xdg-utils`,
    'Recommends: libx264-165 | libx264-164 | libx264-163, pipewire, xdg-desktop-portal, libva2, libva-drm2, libx11-xcb1, libxtst6, libayatana-appindicator3-1 | libappindicator3-1',
    'Suggests: mesa-va-drivers | intel-media-va-driver',
    'Section: devel',
    'Priority: optional',
    'Homepage: https://linkshell.itool.tech/',
    'Description: Follow, steer and approve your coding agents from your phone',
    ' LinkShell runs the coding agents on this computer (Codex, Claude Code and ACP',
    ' agents), keeps their history and lets the LinkShell app on your phone or another',
    ' computer follow them, approve their actions and see this screen, end-to-end',
    ' encrypted.',
    '',
  ].join('\n');
}
