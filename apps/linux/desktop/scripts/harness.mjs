// Runs a packaged LinkShell for Linux in a throwaway world: its own HOME, XDG folders and
// LINKSHELL_HOME, an Xvfb display and a private D-Bus session, so it never touches the
// developer's Host, autostart entries or desktop.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(label, fn, timeout = 90_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (error) { last = error; }
    await sleep(300);
  }
  throw new Error(`${label} timed out${last ? ': ' + last.message : ''}`);
}

export async function world(prefix = 'linkshell-linux-e2e-') {
  const work = await mkdtemp(join(tmpdir(), prefix));
  const home = join(work, 'home');
  // Never `$HOME/.linkshell`: for the default folder, a takeover also sweeps LinkShell processes
  // that name none, which on a developer's machine is their own installed Host.
  const state = join(work, 'state');
  for (const dir of [home, state, join(work, 'runtime-dir'), join(work, 'tmp')]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(state, 'config.json'), JSON.stringify({ gateway: 'off' }));
  const env = {
    PATH: process.env.PATH, LANG: 'C.UTF-8', SHELL: '/bin/sh', USER: process.env.USER,
    HOME: home, TMPDIR: join(work, 'tmp'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
    XDG_RUNTIME_DIR: join(work, 'runtime-dir'), XDG_SESSION_TYPE: 'x11',
    LINKSHELL_HOME: state, LINKSHELL_GATEWAY: 'off', LINKSHELL_ICE_SERVERS: 'off', LINKSHELL_LOCALE: 'en',
    CODEX_HOME: join(work, 'agent-codex'), CLAUDE_CONFIG_DIR: join(work, 'agent-claude'),
    APPIMAGE_EXTRACT_AND_RUN: process.env.APPIMAGE_EXTRACT_AND_RUN,
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return { work, home, state, env };
}

/** Processes running from, or told to use, anything under `work`. */
export function processesIn(work) {
  const found = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let text;
    try { text = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' '); } catch { continue; }
    let exe = '', environ = '';
    try { exe = readlinkSync(`/proc/${name}/exe`); } catch { /* Another user's. */ }
    try { environ = readFileSync(`/proc/${name}/environ`, 'utf8'); } catch { /* Another user's. */ }
    if (text.includes(work) || exe.startsWith(work) || environ.includes(`LINKSHELL_HOME=${work}`)) found.push({ pid: Number(name), cmd: text.trim().slice(0, 200) });
  }
  return found;
}

/** The window's main process: the one with the test profile and no Chromium `--type`. */
export function mainProcess(ctx) {
  return processesIn(ctx.work).find((p) => /linkshell-desktop/.test(p.cmd) && p.cmd.includes('--user-data-dir=') && !/--type=|xvfb|dbus-run-session/.test(p.cmd));
}

export async function cleanup(ctx) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const { pid } of processesIn(ctx.work)) { try { process.kill(pid, signal); } catch { /* Gone. */ } }
    await sleep(1500);
  }
  await rm(ctx.work, { recursive: true, force: true }).catch(() => undefined);
}

/** Starts `executable` under Xvfb and a private session bus; the DevTools port is read from its profile. */
export function launch(ctx, executable, args = [], extraEnv = {}, { keepSession = false } = {}) {
  const profile = join(ctx.work, 'profile');
  const log = [];
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24 +extension RANDR +extension XTEST', 'dbus-run-session', '--',
    // An update replaces the app's process: the X server and the bus must outlive the first one.
    ...(keepSession ? ['sh', '-c', '"$@"; exec sleep 100000', 'sh'] : []),
    executable, `--user-data-dir=${profile}`, '--remote-debugging-port=0', ...args],
  { env: { ...ctx.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => log.push(String(chunk)));
  return { child, log, profile };
}

export async function connect(app) {
  const port = await until('DevTools port', () => {
    const file = join(app.profile, 'DevToolsActivePort');
    return existsSync(file) && readFileSync(file, 'utf8').split('\n')[0];
  });
  const target = await until('workspace page', async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find((t) => t.type === 'page' && t.url.startsWith('linkshell-app://workspace')));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject); });
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const send = (method, params = {}) => new Promise((resolve) => { pending.set(++id, resolve); socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluation failed');
    return reply.result?.result?.value;
  };
  const invoke = async (method, params = {}) => {
    const reply = await evaluate(`window.linkshellDesktop.invokeReply(${JSON.stringify(method)}, ${JSON.stringify(params)})`);
    if (!reply?.ok) throw new Error(`${method}: ${reply?.error}`);
    return reply.result;
  };
  return { evaluate, invoke, send, close: () => socket.close() };
}
