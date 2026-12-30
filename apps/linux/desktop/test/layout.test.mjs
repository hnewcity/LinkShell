import assert from 'node:assert/strict';
import test from 'node:test';
import { debControl, desktopEntry, isRuntimePath, linuxArtifactNames, neededGlibc } from '../scripts/layout.mjs';

test('artifact names carry the version and architecture the updater looks for', () => {
  assert.equal(linuxArtifactNames('1.2.3', 'x64').appImage, 'LinkShell-1.2.3-linux-x64.AppImage');
  assert.equal(linuxArtifactNames('1.2.3', 'arm64').deb, 'linkshell_1.2.3_arm64.deb');
  assert.throws(() => linuxArtifactNames('1.2.3', 'ia32'));
});

test('the runtime keeps this architecture only and no bundled agent binary', () => {
  assert.equal(isRuntimePath('node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude', 'x64'), false);
  assert.equal(isRuntimePath('node_modules/@img/sharp-linux-x64/lib/a.node', 'x64'), true);
  assert.equal(isRuntimePath('node_modules/@img/sharp-linuxmusl-x64/lib/a.node', 'x64'), false);
  assert.equal(isRuntimePath('node_modules/node-pty/build/Release/pty.node', 'x64'), true);
  assert.equal(isRuntimePath('node_modules/node-pty/prebuilds/darwin-x64/pty.node', 'x64'), false);
});

test('the .deb names its architecture and the desktop entry quotes its path', () => {
  assert.match(debControl({ version: '1.2.3', arch: 'x64', installedSizeKb: 1 }), /^Architecture: amd64$/m);
  assert.match(desktopEntry('/a b/linkshell'), /^Exec="\/a b\/linkshell" %U$/m);
  // Electron's app id and WM_CLASS on Linux: what docks match a window to this entry by.
  assert.match(desktopEntry('/x'), /^StartupWMClass=linkshell$/m);
});

test('the glibc a binary needs is its newest symbol version', () => {
  assert.equal(neededGlibc(Buffer.from('\0GLIBC_2.2.5\0GLIBC_2.34\0GLIBC_2.9\0')), '2.34');
  assert.equal(neededGlibc(Buffer.from('nothing')), undefined);
});
