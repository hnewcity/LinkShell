// Imported only into the throwaway AppImages that scripts/update-e2e.mjs builds.
import { app, session } from 'electron';
import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const { LINKSHELL_QA_ROOT: root, LINKSHELL_QA_PROFILE: profile, LINKSHELL_QA_ORIGIN: origin } = process.env;
if (!root || !profile || !profile.startsWith(root + '/') || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin ?? '')) {
  throw new Error('The Linux update test hook requires its disposable fixture.');
}
app.setPath('userData', profile);
rmSync(join(profile, 'DevToolsActivePort'), { force: true });
app.commandLine.appendSwitch('remote-debugging-port', '0');
appendFileSync(join(root, 'events.jsonl'), JSON.stringify({ event: 'app-start', version: app.getVersion(), pid: process.pid }) + '\n');
app.whenReady().then(() => {
  const version = '65530.0.2';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const image = `https://github.com/LiuTianjie/LinkShell/releases/download/desktop-v${version}/LinkShell-${version}-linux-${arch}.AppImage`;
  const routes = new Map([['https://api.github.com/repos/LiuTianjie/LinkShell/releases?per_page=100', '/releases'], [image, '/image'], [image + '.sha256', '/checksum']]);
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.github.com/*', 'https://github.com/*'] }, (details, done) => {
    const route = routes.get(details.url);
    done(route ? { redirectURL: origin + route } : { cancel: true });
  });
});
