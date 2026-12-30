// Starts a packaged LinkShell and checks what only the real package can show: the window and its
// workspace, the bundled Node, CLI, Host and screen helper, what an AppImage sets up, and that
// closing it leaves nothing running.
//
//   node scripts/smoke.mjs <LinkShell.AppImage | unpacked folder>
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { cleanup, connect, launch, mainProcess, processesIn, sleep, until, world } from './harness.mjs';

const target = process.argv[2] && resolve(process.argv[2]);
if (!target || !existsSync(target)) throw new Error('usage: smoke.mjs <LinkShell.AppImage | unpacked folder>');
const appImage = !statSync(target).isDirectory();
const executable = appImage ? target : join(target, existsSync(join(target, 'start-linkshell')) ? 'start-linkshell' : 'linkshell-desktop');
const run = promisify(execFile);
const ctx = await world();
const check = (name) => console.log(`[smoke] ✓ ${name}`);
let app;
try {
  app = launch(ctx, executable);
  const page = await connect(app);
  await until('workspace bridge', () => page.evaluate('!!window.linkshellDesktop && !!document.querySelector(".desktop-root")'));
  assert.equal(await page.evaluate('window.linkshellDesktop.platform'), 'linux');
  assert.equal(await page.evaluate('document.querySelector(".desktop-root").dataset.shell'), 'electron');
  check('window and workspace');

  const about = await page.invoke('about');
  assert.equal(about.standalone, true);
  assert.equal(about.info?.platform, 'linux');
  check(`standalone install ${about.version} (${about.info.format})`);

  const permissions = await page.invoke('permissions');
  assert.equal(permissions.notNeeded, true);
  assert.ok(permissions.linux && !permissions.linux.helperMissing, 'linkshell-screen was not found');
  assert.ok(permissions.linux.encoder, 'no video encoder');
  check(`screen engine: ${permissions.linux.captureBackend}, ${permissions.linux.encoder} (${permissions.linux.hardware ? 'hardware' : 'software'})`);

  // The bundled Node runs the bundled CLI, from the copy outside the mount for an AppImage.
  const runtime = appImage ? join(ctx.env.XDG_DATA_HOME, 'LinkShell/runtime') : target;
  assert.ok(existsSync(join(runtime, 'runtime/node')), `no runtime in ${runtime}`);
  const snapshot = await until('the Host', async () => {
    const { stdout } = await run(join(runtime, 'linkshell'), ['desktop'], { env: ctx.env, timeout: 60_000 });
    const value = JSON.parse(stdout.trim().split('\n').at(-1));
    return value.status === 'running' && value;
  });
  const host = Number(readFileSync(join(ctx.state, 'host.pid'), 'utf8').match(/\d+/)[0]);
  const command = readFileSync(`/proc/${host}/cmdline`, 'utf8').split('\0');
  assert.equal(command[0], join(runtime, 'runtime/node'), `the Host runs ${command[0]}`);
  assert.equal(snapshot.source, 'standalone');
  // The page calls a Host "started by an external CLI" when these two differ.
  assert.equal(snapshot.hostOwner, (await page.invoke('about')).bundle);
  check('Host running from the bundled runtime');

  if (appImage) {
    const entry = readFileSync(join(ctx.env.XDG_DATA_HOME, 'applications/linkshell.desktop'), 'utf8');
    assert.ok(entry.includes(target), entry);
    assert.ok(existsSync(join(ctx.env.XDG_DATA_HOME, 'icons/hicolor/256x256/apps/linkshell.png')));
    check('AppImage menu entry and icon');
  }
  // A development state folder never gets a sign-in entry.
  assert.ok(!existsSync(join(ctx.env.XDG_CONFIG_HOME, 'autostart/linkshell.desktop')));
  await page.invoke('setLoginItem', { enabled: true });
  assert.equal((await page.invoke('loginItem')).enabled, true);
  assert.match(readFileSync(join(ctx.env.XDG_CONFIG_HOME, 'autostart/linkshell.desktop'), 'utf8'), /--hidden/);
  await page.invoke('setLoginItem', { enabled: false });
  assert.equal((await page.invoke('loginItem')).enabled, false);
  check('start at sign-in on and off');

  // Quit as the tray's Quit does: in app mode the Host stops with the window.
  page.close();
  process.kill(mainProcess(ctx).pid, 'SIGTERM');
  await sleep(2000);
  await until('everything to exit', () => processesIn(ctx.work).filter((p) => !/Xvfb|dbus-/.test(p.cmd)).length === 0, 60_000)
    .catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(processesIn(ctx.work))}`); });
  check('quit leaves nothing running');
  console.log('[smoke] passed');
} catch (error) {
  console.error(app?.log.join('').slice(-6000));
  try { console.error(readFileSync(join(ctx.state, 'host.log'), 'utf8').slice(-3000)); } catch { /* No Host. */ }
  throw error;
} finally {
  await cleanup(ctx);
}
