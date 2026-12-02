# Zen Flowcast 云端服务

这个目录提供 Linux 上的远程排队、平台预约和视频号状态查询。三个入口均使用 Node.js 标准库。

| 入口 | 用途 |
| --- | --- |
| `zen-cloud.mjs` | 调用本机已登录的客户端，执行平台预约、统计同步或读取本地视频号状态 |
| `remote-api.mjs` | 接收已授权的预约和同步请求，按顺序执行并返回任务状态 |
| `sph-monitor.mjs` | 在回环地址查询视频号状态，可选通知已确认的过期事件 |

## Linux 主机配置

1. 用服务将运行的同一 Linux 用户安装客户端，并通过客户端正常完成平台登录。在客户端的巡检配置中选择本地模式。准备 Node.js 20.19 或更新版本、支持 cgroup v2 的 systemd 用户会话、util-linux `flock`、`xvfb-run` 和 `xauth`。服务以该用户启动。
2. 将这个 `cloud/` 目录放到 `~/.local/share/zen-flowcast/cloud/`，将两个单元复制到 `~/.config/systemd/user/`。Node 路径不同时，修改各单元的 `ExecStart`。
3. 参照 `.env.example` 在 `~/.config/zen-flowcast/` 中建立 `remote-api.env` 和 `sph-monitor.env`，权限设为 `0600`。每个文件只配置对应服务的随机令牌。配置本机客户端路径、共用锁和账号白名单。`group` 是客户端认可的 `--phone` 分组参数。监控用 `statusId` 匹配 keepalive 的本地账号 ID，省略时按 `group` 匹配本地 ID 或标签。对外接口使用配置中的别名。
4. 使用专门的私有上传目录，每个待预约文件使用唯一文件名。视频接受 `.mp4`、`.mov`，封面接受 `.jpg`、`.jpeg`、`.png`。请求传目录内相对路径，路径组件必须位于该目录中。请通过受信任的主机文件传输入库。
5. 运行 `systemctl --user daemon-reload`，再运行 `systemctl --user enable --now zen-flowcast-remote-api.service zen-flowcast-sph-monitor.service`。先测试 `/health` 和监控 `/status`，核对别名及最近检查时间。若需退出 SSH 后继续运行，使用主机的正常 systemd 用户服务配置保持该用户管理器运行。

所有调用争用同一把 `flock`。子进程在单独的 systemd 服务中运行，使用 Xvfb、`MemoryHigh=1350M`、`MemoryMax=1400M` 和执行时限。部署主机应支持这些 cgroup 设置。进程与原生客户端日志可能包含本机数据，应限制主机用户和日志访问。

## 远程接口

默认监听 `127.0.0.1:18110`。远程连接可用 SSH 隧道，或由部署者配置 HTTPS 入口。`GET /health` 只返回 `{"ok":true}`，用于观察 API 进程是否在服务。其余路由要求 `Authorization: Bearer <API token>`，POST 同时要求 `Content-Type: application/json`。

| 方法 | 路径 | 请求和结果 |
| --- | --- | --- |
| `POST` | `/publish` | 提交平台预约，成功入队返回 `202` 和任务 ID |
| `POST` | `/sync` | 接受 `{"account":"douyin"}`，返回同步任务 ID |
| `GET` | `/jobs` | 返回近期任务，最新提交排在前面 |
| `GET` | `/jobs/<id>` | 返回单项任务的状态与结果 |

`/publish` 请求示例：

```json
{
  "account": "video-channel",
  "video": "example/episode.mp4",
  "cover": "example/cover.jpg",
  "title": "示例标题",
  "description": "示例简介",
  "shortTitle": "示例短标题",
  "tags": "示例",
  "creativeStatement": "none",
  "publishAt": "2030-08-20 06:10"
}
```

`account`、`video`、`title`、`publishAt` 必填，其余字段可选。预约按 Linux 主机时区解释，精度到分钟。队列默认同时容纳 8 个待执行或运行中的任务，满时返回 `429`；同一别名的同一分钟预约在保留期内重复提交时返回 `409`。队列、历史和暂停状态保存在进程内。重启服务前先核对平台后台和待办任务。

预约任务返回 `scheduled` 时，表示客户端回读到目标分钟，且提交后的回执包含 `url_changed`。最终预约记录以平台管理页为准。出现 `needs_manual_verification` 时，到客户端由账号所有者完成验证。出现 `publication_unconfirmed`、`timed_out`、`wrapper_unavailable` 或 `configuration_or_runtime_error` 时，先在平台后台确认是否已有预约。相关账号的后续预约处于暂停状态，人工核对后可重启 API 恢复。遇到 `busy` 表示本机另一项操作持有浏览器锁。服务只执行提交的单次操作。

`ZEN_CLOUD_CLEANUP_VIDEO=1` 可在预约回执满足上述条件后清理本次视频，默认关闭。开启时请使用专有且无需保留副本的上传目录。清理结果随任务返回，封面由上传者管理。

## 只读状态监控

默认监听 `127.0.0.1:18111`，且只允许回环地址。`GET /status` 和 `GET /health` 都要求 `Authorization: Bearer <monitor token>`。用 SSH 隧道或受控的 HTTPS 入口访问；桌面端应指向监控服务，并使用监控令牌。

`/status` 调用本地 `keepalive check --json` 并短时缓存结果。响应中的 `id` 和 `label` 都是部署者配置的公开别名。若状态读取不可用，接口返回 `503`。`/health` 仅显示状态读取成功与否。

需要过期通知时，在监控环境文件填写 HTTPS `ZEN_CLOUD_EXPIRY_WEBHOOK_URL`。服务按间隔读取本地状态，每次检测到一个新的 `expired` 事件会尝试发送一条带账号别名的 JSON 通知。恢复为 `healthy` 或 `expiring_soon` 后可检测下一次过期。

## 离线检查

```sh
node --test cloud/cloud.test.mjs
```

检查本地 HTTP、队列、身份验证、相对文件路径和结构化预约回执。测试仅使用模拟 CLI 返回与本机临时文件。
