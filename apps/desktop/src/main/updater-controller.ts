import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { net, shell } from "electron";
import type { MainKey, MainLocale } from "./locale.js";
import { isMainKey, localizeMainError, localizeUpdaterMessage } from "./locale.js";
import { desktopError } from "./errors.js";
import type { DesktopUpdateState } from "./ipc-contract.js";
import { checkLinuxRelease, linuxReleasePage, relaunchAfterExit, replaceAppImage } from "./linux-update.js";
import { macUpdatePreparation } from "./mac-update-preparation.js";
import type { NativeModule } from "./native.js";
import type { Runtime } from "./runtime.js";
import type { SettingsStore } from "./settings-store.js";
import { AUTO_UPDATE_CHECK_COOLDOWN_MS, PERIODIC_UPDATE_CHECK_INTERVAL_MS, shouldAutoCheckUpdates } from "./update-policy.js";
import {
  checkWindowsRelease,
  cleanWindowsUpdateDownloads,
  compareVersions,
  downloadWindowsInstaller,
  verifyInstaller,
  type DownloadedInstaller,
  type WindowsRelease,
} from "./windows-update.js";


export interface UpdaterDeps {
  mac: boolean;
  windows: boolean;
  linux: boolean;
  runtime: Runtime;
  settings: SettingsStore;
  appVersion: () => string;
  userData: () => string;
  getLocale: () => MainLocale;
  t: (key: MainKey, params?: Record<string, string | number>) => string;
  getNative: () => NativeModule | undefined;
  runHostAction: (name: string, input?: unknown) => Promise<unknown>;
  send: (name: string, detail: unknown) => void;
  noteUpdate: (name: string, version?: unknown) => void;
  getUpdateAvailable: () => string | undefined;
  flush: () => Promise<boolean>;
  flushOrConfirm: (continuing: string) => Promise<boolean>;
  rememberBounds: () => void;
  prepareLocalMediaShutdown: () => Promise<void>;
  quitForUpdate: () => Promise<void>;
}

/**
 * Unifies macOS Sparkle updates and GitHub Releases updates (Windows and Linux, x64 & arm64) behind
 * one clean controller, ensuring drafts, bounds, and sidecar flush cleanly before relaunch. Windows
 * hands the swap to its installer; a Linux AppImage replaces its own file; a .deb or a tarball is
 * only told about the new version (its package manager or its user owns the files).
 */
export class UpdaterController {
  relaunching = false;
  private windowsUpdate: DesktopUpdateState = { checking: false, installing: false, available: false, message: "" };
  private windowsInstaller?: WindowsRelease;
  private windowsDownloaded?: DownloadedInstaller;
  private windowsInstallerChild?: ChildProcess;
  private macUpdate: DesktopUpdateState = { checking: false, installing: false, available: false, message: "" };
  private lastUpdateCheck = 0;
  private cleanTimer?: ReturnType<typeof setTimeout>;
  private initialCheckTimer?: ReturnType<typeof setTimeout>;
  private periodicCheckTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: UpdaterDeps) {}

  stop(): void {
    if (this.cleanTimer) { clearTimeout(this.cleanTimer); this.cleanTimer = undefined; }
    if (this.initialCheckTimer) { clearTimeout(this.initialCheckTimer); this.initialCheckTimer = undefined; }
    if (this.periodicCheckTimer) { clearInterval(this.periodicCheckTimer); this.periodicCheckTimer = undefined; }
  }

  private windowsUpdateCache(): string {
    return join(this.deps.userData(), "windows-updates", this.deps.runtime.scope);
  }

  /** Windows and Linux: GitHub Releases, read by this controller (the Mac's Sparkle reads its own feed). */
  private get github(): boolean {
    return this.deps.windows || this.deps.linux;
  }

  /** A Linux message where its Windows one would name the wrong system or file. */
  private tl(key: MainKey, params?: Record<string, string | number>): string {
    const linuxKey = key.replace(/^win\./, "linux.");
    return this.deps.t(this.deps.linux && isMainKey(linuxKey) ? linuxKey : key, params);
  }

  private isBusy(): boolean {
    return this.github
      ? this.windowsUpdate.checking || this.windowsUpdate.installing
      : this.macUpdate.checking || this.macUpdate.installing;
  }

  private emitWindowsEvent(detail: { name: string; message?: string; version?: string }): void {
    const { name, message, version } = detail;
    this.windowsUpdate = {
      ...this.windowsUpdate,
      ...(message === undefined ? {} : { message }),
      ...(version === undefined ? {} : { version }),
    };
    if (name === "checking") this.windowsUpdate.checking = true;
    if (name === "available" || name === "current") {
      this.windowsUpdate.available = name === "available";
      this.windowsUpdate.checkedAt = Date.now();
    }
    if (name === "current") this.windowsUpdate.version = undefined;
    if (name === "installing") this.windowsUpdate.installing = true;
    if (name === "finished") {
      this.windowsUpdate.checking = false;
      this.windowsUpdate.installing = false;
    }
    this.deps.noteUpdate(name, version);
    this.deps.send("linkshell-desktop-update", detail);
  }

  private recordMacEvent(name: string, detail: Record<string, unknown>, message: unknown): void {
    const nextMessage = typeof message === "string" ? message : this.macUpdate.message;
    const nextVersion = typeof detail.version === "string" ? detail.version : this.macUpdate.version;
    this.macUpdate = { ...this.macUpdate, message: nextMessage, version: nextVersion };
    if (name === "checking") this.macUpdate.checking = true;
    if (name === "available" || name === "current") {
      this.macUpdate.available = name === "available";
      this.macUpdate.checkedAt = Date.now();
    }
    if (name === "current") this.macUpdate.version = undefined;
    if (name === "installing") this.macUpdate.installing = true;
    if (name === "finished") {
      this.macUpdate.checking = false;
      this.macUpdate.installing = false;
    }
  }

  assertChannelSwitchAllowed(): void {
    if (this.isBusy()) {
      throw desktopError("updateInProgress", "更新正在进行，请稍后再切换通道");
    }
  }

  beforeChannelSave(): void {
    if (!this.github) return;
    this.windowsInstaller = undefined;
    this.emitWindowsEvent({ name: "current", message: this.deps.t("win.channel") });
  }

  afterChannelSave(channel: string): void {
    if (this.deps.mac) {
      this.macUpdate = { checking: false, installing: false, available: false, message: this.deps.t("win.channel") };
      this.deps.noteUpdate("current");
    }
    this.deps.getNative()?.updaterChannel(channel);
  }

  status(): DesktopUpdateState | undefined {
    const { mac, runtime, t } = this.deps;
    if (this.github && runtime.standalone) return this.windowsUpdate;
    if (mac && runtime.standalone && (this.macUpdate.checking || this.macUpdate.installing || this.macUpdate.available || this.macUpdate.checkedAt)) {
      return this.macUpdate;
    }
    const available = this.deps.getUpdateAvailable();
    if (mac && runtime.standalone && available !== undefined) {
      return {
        checking: false,
        installing: false,
        available: true,
        ...(available ? { version: available } : {}),
        message: available ? t("mac.available", { version: available }) : t("update.found").replace(/…$/, ""),
      };
    }
    return undefined;
  }

  start(launchCheckUpdates: boolean): void {
    const { runtime, settings, t } = this.deps;
    if (this.github && runtime.standalone) {
      void cleanWindowsUpdateDownloads(this.windowsUpdateCache());
      this.cleanTimer = setTimeout(() => { this.cleanTimer = undefined; void cleanWindowsUpdateDownloads(this.windowsUpdateCache()); }, 60_000);
      this.cleanTimer.unref();
      if (!launchCheckUpdates) {
        this.initialCheckTimer = setTimeout(() => { this.initialCheckTimer = undefined; this.maybeAutoCheck(); }, 3_000);
        this.initialCheckTimer.unref();
      }
      this.periodicCheckTimer = setInterval(() => this.maybeAutoCheck(PERIODIC_UPDATE_CHECK_INTERVAL_MS), 60_000);
      this.periodicCheckTimer.unref();
      return;
    }
    const native = this.deps.getNative();
    if (!native || !runtime.standalone) return;
    const prepare = macUpdatePreparation({
      confirm: () => this.deps.flushOrConfirm(t("flush.install")),
      prepare: async (options) => {
        await this.deps.prepareLocalMediaShutdown().catch(() => undefined);
        this.deps.rememberBounds();
        await settings.save();
        const targetVersion = this.macUpdate.version || this.deps.getUpdateAvailable();
        return this.deps.runHostAction("prepare-update", {
          ...(targetVersion ? { targetVersion } : {}),
          ...(options?.force ? { force: true } : {}),
        });
      },
      recover: () => this.deps.runHostAction("recover-update"),
      resume: () => { this.relaunching = true; this.deps.getNative()?.updaterPrepared(); },
      cancelled: () => {
        const message = t("mac.postponed");
        this.recordMacEvent("message", {}, message);
        this.recordMacEvent("finished", {}, undefined);
        this.deps.send("linkshell-desktop-update", { name: "message", message });
        this.deps.send("linkshell-desktop-update", { name: "finished" });
      },
      text: {
        paused: (why) => t("mac.paused", { message: why }),
        recover: (why) => t("mac.recoverSentence", { message: why }),
        get retry() { return t("mac.retry"); },
      },
      failed: (message) => {
        this.recordMacEvent("message", {}, message);
        this.recordMacEvent("finished", {}, undefined);
        this.deps.send("linkshell-desktop-update", { name: "message", message });
        this.deps.send("linkshell-desktop-update", { name: "finished" });
      },
    });
    native.updaterStart({
      event: (name, detail) => {
        if (name === "prepare") {
          // User explicitly confirmed install via Sparkle: pass force so stale/stuck markers self-heal.
          void prepare({ force: true });
          return;
        }
        if (name === "recover") {
          this.relaunching = false;
          void this.deps.runHostAction("recover-update").catch((error: unknown) => {
            this.deps.send("linkshell-desktop-update", {
              name: "message",
              message: t("mac.recover", { message: localizeMainError(this.deps.getLocale(), error) }),
            });
          });
        }
        const localizedMessage = "message" in detail ? localizeUpdaterMessage(this.deps.getLocale(), detail.message) : undefined;
        this.recordMacEvent(name, detail, localizedMessage);
        this.deps.noteUpdate(name, detail?.version);
        this.deps.send("linkshell-desktop-update", { name, ...detail, ...("message" in detail ? { message: localizedMessage } : {}) });
      },
    }, settings.updateChannel());
    if (!launchCheckUpdates) {
      this.initialCheckTimer = setTimeout(() => { this.initialCheckTimer = undefined; this.maybeAutoCheck(); }, 3_000);
      this.initialCheckTimer.unref();
    }
    this.periodicCheckTimer = setInterval(() => this.maybeAutoCheck(PERIODIC_UPDATE_CHECK_INTERVAL_MS), 60_000);
    this.periodicCheckTimer.unref();
  }

  check(): { started: boolean } {
    this.lastUpdateCheck = Date.now();
    if (this.github && this.deps.runtime.standalone) {
      void this.checkWindows();
      return { started: true };
    }
    const native = this.deps.getNative();
    if (!native || !this.deps.runtime.standalone) return { started: false };
    native.updaterCheck();
    return { started: true };
  }

  maybeAutoCheck(cooldownMs = AUTO_UPDATE_CHECK_COOLDOWN_MS): void {
    if (!shouldAutoCheckUpdates({
      enabled: this.deps.settings.autoCheck(),
      standalone: this.deps.runtime.standalone,
      busy: this.isBusy(),
      lastCheckAt: this.lastUpdateCheck,
      now: Date.now(),
      cooldownMs,
    })) return;
    this.check();
  }

  install(): { started?: boolean } {
    if (this.deps.windows) return this.downloadWindows();
    if (this.deps.linux) return this.installLinux();
    this.deps.getNative()?.updaterInstall();
    return {};
  }

  private async checkWindows(): Promise<void> {
    if (this.windowsUpdate.checking || this.windowsUpdate.installing) return;
    const t = (key: MainKey, params?: Record<string, string | number>) => this.tl(key, params);
    this.emitWindowsEvent({ name: "checking", message: t("win.checking") });
    try {
      const arch = process.arch === "arm64" ? "arm64" : "x64";
      const fetch = (url: string, init?: RequestInit) => net.fetch(url, init);
      const beta = this.deps.settings.updateChannel() === "beta";
      const release = this.deps.linux ? await checkLinuxRelease(fetch, beta, arch) : await checkWindowsRelease(fetch, beta, arch);
      this.windowsInstaller = release && compareVersions(release.version, this.deps.appVersion()) > 0 ? release : undefined;
      if (this.windowsInstaller) {
        this.emitWindowsEvent({
          name: "available",
          version: this.windowsInstaller.version,
          message: t(this.deps.linux && this.deps.runtime.linux?.format !== "appimage" ? "linux.availableManual" : "win.available", { version: this.windowsInstaller.version }),
        });
      } else {
        this.emitWindowsEvent({ name: "current", message: release ? t("win.current") : t("win.none") });
      }
    } catch (error) {
      this.emitWindowsEvent({
        name: "message",
        message: t("win.checkFailed", { message: localizeMainError(this.deps.getLocale(), error) }),
      });
    } finally {
      this.emitWindowsEvent({ name: "finished" });
    }
  }

  private async launchWindowsInstaller(download: DownloadedInstaller): Promise<void> {
    const folder = this.deps.runtime.folder;
    if (!folder) throw desktopError("notWindowsStandalone", "当前不是 Windows 独立安装");
    if (this.windowsInstallerChild?.pid && this.windowsInstallerChild.exitCode === null) {
      throw desktopError("installerRunning", "安装程序仍在运行，请先回到安装窗口继续或关闭它");
    }
    const { readFile, rm } = await import("node:fs/promises");
    const ready = join(download.directory, "ready");
    const home = resolve(this.deps.runtime.home);
    await rm(ready, { force: true });
    const child = spawn(download.path, ["--update", "--wait-pid", String(process.pid), "--target", folder, "--home", home, "--ready", ready], {
      detached: true,
      stdio: "ignore",
      cwd: download.directory,
      // The updater's window speaks the language chosen in the app, not the one Windows is set to.
      env: { ...process.env, LINKSHELL_HOME: home, LINKSHELL_INSTALLER_LANG: this.deps.getLocale() },
    });
    this.windowsInstallerChild = child;
    let failed: Error | undefined;
    const onError = (error: Error) => { failed = error; };
    child.on("error", onError);
    try {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (failed) throw failed;
        if (child.exitCode !== null) throw desktopError("installerExited", "安装程序已退出，请重试更新");
        const acknowledged = Number(await readFile(ready, "utf8").catch(() => ""));
        if (child.pid && acknowledged === child.pid) { child.unref(); return; }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw desktopError("installerNotReady", "安装程序未能就绪，LinkShell 保持运行；请关闭安装窗口后重试");
    } finally {
      child.removeListener("error", onError);
    }
  }

  private downloadWindows(): { started: boolean } {
    const { windows, runtime, t } = this.deps;
    if (!windows || !runtime.folder) throw desktopError("notWindowsStandalone", "当前不是 Windows 独立安装");
    if (!this.windowsInstaller) throw desktopError("checkUpdatesFirst", "请先检查更新");
    if (this.windowsInstallerChild?.pid && this.windowsInstallerChild.exitCode === null) {
      throw desktopError("installerRunning", "安装程序仍在运行，请先回到安装窗口继续或关闭它");
    }
    if (this.windowsUpdate.checking || this.windowsUpdate.installing) return { started: false };
    const release = this.windowsInstaller;
    this.emitWindowsEvent({ name: "installing", message: t("win.downloading") });
    void (async () => {
      try {
        if (this.windowsDownloaded?.version !== release.version) {
          if (this.windowsDownloaded) {
            await import("node:fs/promises").then(({ rm }) => rm(this.windowsDownloaded!.directory, { recursive: true, force: true }));
          }
          this.windowsDownloaded = undefined;
          this.windowsDownloaded = await downloadWindowsInstaller(
            release,
            this.windowsUpdateCache(),
            (url, init) => net.fetch(url, init),
            (received, total) => {
              this.emitWindowsEvent({
                name: "message",
                message: t("win.progress", {
                  percent: Math.floor((received / total) * 100),
                  received: (received / 1048576).toFixed(1),
                  total: (total / 1048576).toFixed(1),
                }),
              });
            },
          );
        }
        this.emitWindowsEvent({ name: "message", message: t("win.downloaded") });
        if (!(await this.deps.flushOrConfirm(t("flush.install")))) {
          this.emitWindowsEvent({ name: "message", message: t("win.postponed") });
          return;
        }
        await verifyInstaller(this.windowsDownloaded);
        await this.deps.prepareLocalMediaShutdown().catch(() => undefined);
        this.emitWindowsEvent({ name: "message", message: t("win.launching") });
        await this.launchWindowsInstaller(this.windowsDownloaded);
        await this.deps.quitForUpdate();
      } catch (error) {
        if (this.windowsDownloaded && (!this.windowsInstallerChild?.pid || this.windowsInstallerChild.exitCode !== null)) {
          const failed = this.windowsDownloaded;
          this.windowsDownloaded = undefined;
          await import("node:fs/promises").then(({ rm }) => rm(failed.directory, { recursive: true, force: true })).catch(() => undefined);
        }
        this.emitWindowsEvent({
          name: "message",
          message: t("win.failed", { message: localizeMainError(this.deps.getLocale(), error) }),
        });
      } finally {
        this.emitWindowsEvent({ name: "finished" });
      }
    })();
    return { started: true };
  }

  /**
   * The AppImage path, as the Mac's: stop the Host (`prepare-update` writes the marker the next
   * start recovers from), swap the file, start the new one after this process exits. The new
   * AppImage refreshes the runtime copy before its `startup` brings the Host back.
   */
  private installLinux(): { started: boolean } {
    const { runtime } = this.deps;
    const t = (key: MainKey, params?: Record<string, string | number>) => this.tl(key, params);
    if (!runtime.linux) throw desktopError("notLinuxStandalone", "当前不是 Linux 独立安装");
    if (!this.windowsInstaller) throw desktopError("checkUpdatesFirst", "请先检查更新");
    if (this.windowsUpdate.checking || this.windowsUpdate.installing) return { started: false };
    const release = this.windowsInstaller;
    const appImage = runtime.linux.appImage;
    if (runtime.linux.format !== "appimage" || !appImage) {
      void shell.openExternal(linuxReleasePage(release.version));
      this.emitWindowsEvent({ name: "message", message: t("linux.openedPage", { version: release.version }) });
      return { started: false };
    }
    this.emitWindowsEvent({ name: "installing", message: t("win.downloading") });
    void (async () => {
      let hostStopped = false;
      try {
        if (this.windowsDownloaded?.version !== release.version) {
          if (this.windowsDownloaded) await rm(this.windowsDownloaded.directory, { recursive: true, force: true }).catch(() => undefined);
          this.windowsDownloaded = undefined;
          this.windowsDownloaded = await downloadWindowsInstaller(
            release,
            join(this.deps.userData(), "linux-updates", runtime.scope),
            (url, init) => net.fetch(url, init),
            (received, total) => this.emitWindowsEvent({
              name: "message",
              message: t("win.progress", {
                percent: Math.floor((received / total) * 100),
                received: (received / 1048576).toFixed(1),
                total: (total / 1048576).toFixed(1),
              }),
            }),
          );
        }
        const download = this.windowsDownloaded;
        this.emitWindowsEvent({ name: "message", message: t("win.downloaded") });
        if (!(await this.deps.flushOrConfirm(t("flush.install")))) {
          this.emitWindowsEvent({ name: "message", message: t("win.postponed") });
          return;
        }
        await verifyInstaller(download);
        await this.deps.prepareLocalMediaShutdown().catch(() => undefined);
        this.deps.rememberBounds();
        await this.deps.settings.save();
        this.emitWindowsEvent({ name: "message", message: t("linux.stoppingHost") });
        await this.deps.runHostAction("prepare-update", { targetVersion: release.version, force: true });
        hostStopped = true;
        this.emitWindowsEvent({ name: "message", message: t("win.launching") });
        await replaceAppImage(download.path, appImage);
        this.windowsDownloaded = undefined;
        await rm(download.directory, { recursive: true, force: true }).catch(() => undefined);
        this.relaunching = true;
        relaunchAfterExit(process.pid, appImage, relaunchArgs(process.argv), process.env);
        await this.deps.quitForUpdate();
      } catch (error) {
        this.relaunching = false;
        // The old AppImage is still whole: bring its Host back rather than leave the computer offline.
        if (hostStopped) await this.deps.runHostAction("recover-update").catch(() => undefined);
        this.emitWindowsEvent({
          name: "message",
          message: t("win.failed", { message: localizeMainError(this.deps.getLocale(), error) }),
        });
      } finally {
        this.emitWindowsEvent({ name: "finished" });
      }
    })();
    return { started: true };
  }
}

/** What the relaunched window keeps from this one's command line: only the state directory. */
export function relaunchArgs(argv: readonly string[]): string[] {
  const index = argv.indexOf("--home");
  return index >= 0 && argv[index + 1] ? ["--home", argv[index + 1]!] : [];
}
