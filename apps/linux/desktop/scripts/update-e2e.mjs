// The AppImage's self-update, end to end: two throwaway versions made from a built AppImage, a
// loopback server standing in for GitHub, and the real check → download → verify → stop the Host
// → replace → reopen → Host back path. A corrupt download must leave the old file alone.
//
//   node scripts/update-e2e.mjs <LinkShell.AppImage>
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cleanup, connect, launch, processesIn, until, world } from './harness.mjs';
import { ARCHES, linuxArtifactNames, normalizeLinuxArch } from './layout.mjs';
import { pinned } from './package.mjs';

const source = process.argv[2] && resolve(process.argv[2]);
if (!source || !existsSync(source)) throw new Error('usage: update-e2e.mjs <LinkShell.AppImage>');
const appRoot = resolve(fileURLToPath(import.meta.url), '../..');
const arch = normalizeLinuxArch();
const run = promisify(execFile);
const base = '65530.0.1';
const next = '65530.0.2';
const ctx = await world('linkshell-linux-update-');
const check = (name) => console.log(`[update-e2e] ✓ ${name}`);
const sha = async (file) => { const hash = createHash('sha256'); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex'); };

async function build(version) {
  const work = join(ctx.work, `build-${version}`);
  await mkdir(work, { recursive: true });
  await run(source, ['--appimage-extract'], { cwd: work, maxBuffer: 64 * 1024 * 1024 });
  const dir = join(work, 'squashfs-root');
  for (const name of ['resources/app/package.json', 'runtime/cli/package.json', 'runtime/cli/node_modules/@linkshell/host/package.json', 'standalone.json']) {
    const file = join(dir, name);
    const value = JSON.parse(await readFile(file, 'utf8'));
    value.version = version;
    await writeFile(file, JSON.stringify(value, null, 2));
  }
  const main = join(dir, 'resources/app/dist/main/main.js');
  await writeFile(main, `import './update-e2e-hook.mjs';\n${await readFile(main, 'utf8')}`);
  await cp(join(appRoot, 'test/fixtures/update-e2e-hook.mjs'), join(main, '../update-e2e-hook.mjs'));
  const output = join(ctx.work, `${version}.AppImage`);
  await run(await pinned('appimagetool', arch), ['--no-appstream', '--runtime-file', await pinned('runtime', arch), dir, output],
    { env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1', ARCH: ARCHES[arch].appimage, NO_STRIP: '1' }, maxBuffer: 64 * 1024 * 1024 });
  await rm(work, { recursive: true, force: true });
  return output;
}

let server, app;
try {
  const oldImage = await build(base);
  const newImage = await build(next);
  const installed = join(ctx.work, 'apps dir', 'LinkShell.AppImage');
  await mkdir(join(installed, '..'), { recursive: true });
  await copyFile(oldImage, installed);
  check('built two versions');

  let corrupt = true;
  const name = linuxArtifactNames(next, arch).appImage;
  const url = `https://github.com/LiuTianjie/LinkShell/releases/download/desktop-v${next}/${name}`;
  const size = statSync(newImage).size;
  const digest = await sha(newImage);
  server = createServer((request, response) => {
    if (request.url === '/releases') {
      response.end(JSON.stringify([{ tag_name: `desktop-v${next}`, assets: [{ name, size, browser_download_url: url }, { name: `${name}.sha256`, browser_download_url: `${url}.sha256` }] }]));
    } else if (request.url === '/checksum') {
      response.end(`${digest}  ${name}\n`);
    } else if (request.url === '/image') {
      if (corrupt) response.end(Buffer.alloc(size));
      else createReadStream(newImage).pipe(response);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const profile = join(ctx.work, 'profile');
  app = launch(ctx, installed, [], { LINKSHELL_QA_ROOT: ctx.work, LINKSHELL_QA_PROFILE: profile, LINKSHELL_QA_ORIGIN: `http://127.0.0.1:${server.address().port}` }, { keepSession: true });

  const runtime = join(ctx.env.XDG_DATA_HOME, 'LinkShell/runtime');
  const host = async () => {
    const { stdout } = await run(join(runtime, 'linkshell'), ['desktop'], { env: ctx.env, timeout: 60_000 });
    const value = JSON.parse(stdout.trim().split('\n').at(-1));
    return value.status === 'running' && value;
  };
  const hostPid = () => Number(readFileSync(join(ctx.state, 'host.pid'), 'utf8').match(/\d+/)[0]);
  const ready = async () => {
    const page = await connect(app);
    await until('bridge', () => page.evaluate('!!window.linkshellDesktop && !!document.querySelector(".desktop-root")'));
    return page;
  };
  let page = await ready();
  await until('the Host', host);
  const oldPid = hostPid();
  const oldDigest = await sha(installed);
  const status = () => page.invoke('updateStatus');
  const offered = async () => {
    await page.invoke('checkUpdates');
    return until('the new version', async () => { const s = await status(); return s?.available && !s.checking && s.version === next && s; });
  };
  await offered();
  check(`${base} offers ${next}`);

  await page.invoke('installUpdate');
  await until('the corrupt download to be refused', async () => { const s = await status(); return !s.installing && /SHA-256/.test(s.message) && s; });
  assert.equal(await sha(installed), oldDigest);
  assert.equal(hostPid(), oldPid);
  assert.ok(await host());
  check('a corrupt download leaves the AppImage and the Host alone');

  corrupt = false;
  await offered();
  await page.invoke('installUpdate');
  page.close();
  await until('the new version to start', async () => (await readFile(join(ctx.work, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map(JSON.parse).some((e) => e.version === next), 240_000);
  assert.equal(await sha(installed), digest);
  check('the file was replaced and the new version started');

  page = await ready();
  assert.equal((await page.invoke('about')).version, next);
  const snapshot = await until('the new Host', async () => { const value = await host(); return value && hostPid() !== oldPid && value; }, 120_000);
  assert.equal(JSON.parse(readFileSync(join(runtime, 'standalone.json'), 'utf8')).version, next);
  await until('the update marker to clear', () => !existsSync(join(ctx.state, 'desktop-update.json')), 60_000);
  assert.ok(!existsSync(`/proc/${oldPid}`), 'the old Host is still running');
  check(`Host back on the new runtime (${snapshot.status})`);
  console.log('[update-e2e] passed');
} catch (error) {
  console.error(app?.log.join('').slice(-6000));
  try { console.error(readFileSync(join(ctx.state, 'host.log'), 'utf8').slice(-3000)); } catch { /* No Host. */ }
  console.error(processesIn(ctx.work));
  throw error;
} finally {
  server?.close();
  server?.closeAllConnections();
  await cleanup(ctx);
}
