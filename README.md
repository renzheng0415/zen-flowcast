# Zen FlowCast

多平台视频发布、视频号登录巡检和作品数据复盘工作台。基于 Electron 和 Vue，提供桌面界面、CLI、HTTP API 和 MCP 接入。

## 使用方式

- **发布**：从「视频管理」选择素材和账号。抖音和视频号支持从 CLI 走创作者后台预约。传入同目录的 `cover_3x4.jpg` 和 `cover_4x3.jpg` 可尝试分别设置封面。预约或封面无法回读时停止确认，平台要求身份验证时请到创作者后台处理。
- **视频号长续航**：本机巡检适合电脑经常在线的用户。云端巡检由 Linux 服务器运行，桌面端查看状态。请在实际负责发布的设备上扫码，平台会话过期时重新登录。见 [巡检指南](docs/keepalive-guide.md) 和 [云端部署](cloud/README.md)。
- **数据复盘**：筛选日期、分组和平台，查看作品榜单、互动和转粉、同题跨平台对比与发布时间分布。支持读取旧版 `data-stats` 目录并导出 Markdown、CSV。见 [复盘指南](docs/data-review-guide.md)。
- **发布内容规则**：在「项目与规范」按需启用网址清理、必带标签、禁用词和后缀。每项规则都由使用者配置，默认关闭。CLI 可通过 `--guard-config` 指定配置文件。

## 从源码运行

准备 Node.js 20 和 Yarn 1.22。

```sh
corepack enable
yarn install
yarn build:dir
yarn electron .
```

```sh
yarn electron . cli review --days 30 --platform dy --format md
yarn electron . cli keepalive status --json
```

更多入口见 [CLI](docs/cli.md)、[HTTP API](docs/http-api.md) 和 [MCP](docs/mcp.md)。

当前使用离线数据与模拟流程验证。平台页面和规则可能更新，预约和双封面上线前请用自己的授权测试账号核对。

## 许可证

GPL-2.0-only。上游为 [MatrixMedia v0.15.3](https://github.com/hanliang97/MatrixMedia/tree/v0.15.3)，感谢 lhl 和原项目贡献者。见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。
