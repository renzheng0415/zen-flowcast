# 视频号长续航

| 模式 | 适合 | 安装和运行 |
| --- | --- | --- |
| 本机 | 无云服务器，电脑常在线 | 在桌面应用添加视频号账号并扫码，选择本机模式。应用运行时按设定间隔检查。 |
| 云端 | 有持续运行的 Linux 服务器 | 服务器上的独立应用负责扫码和巡检，桌面端填写经过鉴权的状态地址。见 [云端部署](../cloud/README.md)。 |
| 关闭 | 手动查看登录状态 | 应用停止定时巡检。 |

每个视频号选择一台负责登录和发布的设备。网络故障显示连接异常，平台明确返回失效时提示重新扫码。默认在首次确认后 20 小时提醒，实际有效期由平台决定。电脑关机、睡眠或断网时，本机检查暂停。

## 让本机在关闭主界面后继续检查

桌面应用关闭窗口后仍可在托盘运行。需要彻底退出应用后继续检查时，在已安装的应用中选择「导出后台巡检模板」。

- macOS 将导出的 plist 移到 `~/Library/LaunchAgents/`，用 `launchctl bootstrap gui/$(id -u)` 加载该文件。
- Linux 将导出的服务与计时器放入 `~/.config/systemd/user/`，执行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now zen-keepalive.timer`。后台任务要能在该用户的图形会话中启动 Electron。
- Windows 以自己的登录账户运行导出的 PowerShell 文件，计划任务在用户会话在线时执行。

模板默认每 25 分钟调用一次本机 CLI。桌面端已在运行时，由桌面端负责检查。测试 Webhook 会向配置的地址发出一条通知。Webhook 和云端令牌保存在本机系统密钥存储。

```sh
zen-flowcast cli keepalive status --json
zen-flowcast cli keepalive check --json
```
