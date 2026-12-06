# Vivic 远程中继插件（vivic-relay）

将本机 OpenClaw / Vivic 网关通过公网 WebSocket 反向中继安全暴露给异地手机，使手机在 4G、5G 或任意 Wi-Fi 下无需同局域网、无需 Tailscale 或路由器端口映射即可扫码配对、实时通话和使用卡片。

## 工作原理

- 插件作为 OpenClaw 后台服务启动，自动在 OpenClaw 状态目录的 `vivic-relay/identity.json`（权限 `0600`）生成并持久化本机唯一的 `tunnelId` 与 `secret`。
- 插件主动向 `wss://vivic.edsionc.top/r/_tunnel` 建立加密长连接并自动断线重连，将实时连接状态写入 `vivic-relay/status.json`（不含密钥）。
- 所有经公网转入本机网关的 WebSocket 与移动端媒体/API 请求都会按严格白名单过滤请求头，并强制重建 `X-Forwarded-For`、`X-Real-IP`、`X-Forwarded-Proto` 与 `Host`，确保 OpenClaw 始终将其识别为远端连接，完整保留原版设备配对与令牌认证。
- 安装向导不会把临时中继地址写死为原版 `device-pair.publicUrl` 永久默认值；执行 `npm run setup`、`npm run pair -- --owner`（主人手机）或 `npm run pair`（其他手机）时，若本机中继在线且网关兼容则自动附带公网中继地址，若停用中继或离线则自动回退局域网 / Tailscale。

## 可选配置

在 `~/.openclaw/openclaw.json` 的 `plugins.entries.vivic-relay.config` 中可调整：

- `enabled`：默认 `true`，设为 `false` 可关闭公网中继（停用后原版 `openclaw qr` 和 `npm run pair` 均自动使用局域网或 Tailscale）。
- `relayUrl`：默认 `wss://vivic.edsionc.top/r/_tunnel`，自建中继时必须使用 `wss://`（仅本机回环调试允许 `ws://`）。
- `publicBaseUrl`：默认 `wss://vivic.edsionc.top/r`。
- `token`：连接开启了 `RELAY_REGISTER_TOKEN` 的私有中继时填写。
