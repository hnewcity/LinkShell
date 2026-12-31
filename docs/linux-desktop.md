# Linux 桌面版

和 Mac、Windows 同一个 Electron 窗口（`apps/desktop`），加上内置的 Node、CLI、Host 和画面引擎 `linkshell-screen`。需要 glibc 2.35 及以上（Ubuntu 22.04、Debian 12 或更新），x64 或 arm64。

## 三种包

| 包 | 位置 | 更新 | Chromium 沙箱 |
| --- | --- | --- | --- |
| AppImage | 任意可写目录 | App 内自动替换 | 系统允许非特权 user namespace 时开启，否则关闭 |
| `.deb` | `/opt/LinkShell` | 提示下载新版 | 开启（setuid helper，加 AppArmor 配置） |
| `tar.gz` | 任意目录，`install-desktop-entry.sh` 加菜单项 | 提示下载新版 | 同 AppImage |

Ubuntu 24.04 起默认限制非特权 user namespace，AppImage 和 `tar.gz` 在上面会以 `--no-sandbox` 启动。想保留沙箱就用 `.deb`。

AppImage 启动时把 `runtime/` 复制到 `~/.local/share/LinkShell/runtime`，Host 和 systemd 用户服务从那里运行，关掉窗口后仍然有效。开机启动写 `~/.config/autostart/linkshell.desktop`。

## 画面与硬件加速

设置页“远程屏幕与控制”显示实际使用的会话、采集方式和编码器。编码器按 NVENC、VA-API、x264 的顺序选择。

- **NVIDIA**：用户态驱动和内核模块版本必须一致。驱动自动升级后没重启时两者不一致，NVENC 和 OpenGL 都会失败并退回软件，重启即可。
- **AMD / Intel**：安装 `mesa-va-drivers` 或 `intel-media-va-driver`。
- **没有 GPU 编码器**：需要系统的 `libx264`（`.deb` 默认装上；AppImage 和 `tar.gz` 要自己装）。
- **Wayland**：第一次查看画面时系统询问是否允许共享和控制。20 秒没人点（电脑前没人）时，GNOME 上改用 Mutter 采集，键鼠走 `/dev/uinput`（需要当前用户可写），10 分钟内不再弹框。点了“拒绝”则不会用任何其他方式采集。其他桌面没有这个回退，需要先在电脑前允许一次。
- **无人登录时启动的服务**：开了 linger 时 Host 可能早于桌面启动。查看画面时它从 `systemctl --user show-environment` 取得显示环境，不需要额外的启动脚本。

诊断：`linkshell screen --check`，或 `linkshell-screen --probe`。

## 开发与测试

```bash
pnpm --filter @linkshell/linux-desktop build:standalone        # artifacts/ 下生成三种包
node apps/linux/desktop/scripts/smoke.mjs <AppImage 或解压目录>
node apps/linux/desktop/scripts/update-e2e.mjs <AppImage>
pnpm --filter @linkshell/linux-desktop test
```

冒烟和更新测试使用临时 `HOME`、独立的 `LINKSHELL_HOME`、Xvfb 和私有 D-Bus，不影响本机正在运行的 Host。本机构建的包要求本机的 glibc 版本，发布包由 CI 在 ubuntu-22.04 上构建。

## 验收

CI 只覆盖 Xvfb 上的软件编码。发版前在实机上运行：

```bash
cd apps/linux/screen
cargo build --release --bin linkshell-screen --example receiver
# Xvfb 上的完整会话（解码、改分辨率、按需关键帧、输入），指定 GPU 编码器
LINKSHELL_E2E_ENCODER=nvenc xvfb-run -a -s "-screen 0 1280x720x24 +extension RANDR +extension DAMAGE +extension XFIXES +extension XTEST" \
  env XDG_SESSION_TYPE=x11 WAYLAND_DISPLAY= python3 scripts/xvfb-e2e.py target/release/linkshell-screen target/release/examples/receiver
# 当前登录的桌面（Wayland 会弹授权框；不发送输入，不保存画面）
python3 scripts/live-e2e.py target/release/linkshell-screen target/release/examples/receiver
```

VA-API 用 `LINKSHELL_E2E_ENCODER=vaapi`，需要 AMD 或 Intel 显卡。

## 暂不支持

融合模式、虚拟显示器和虚拟麦克风。
