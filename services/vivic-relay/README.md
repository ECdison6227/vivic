# Vivic Public Remote Relay（services/vivic-relay）

多租户、零配置的公网 WebSocket + 移动端受限 HTTP 反向中继服务，用于支撑所有 Vivic 用户的异地手机扫码配对与实时连接。

## 本地 / 手动试运行

手动运行默认写入当前服务账号可写的 `./data` 目录（启动时会先做目录写权限预检，不可写时立即失败退出）：

```bash
cd services/vivic-relay
npm install
RELAY_HOST=127.0.0.1 \
RELAY_PORT=18798 \
RELAY_PUBLIC_ORIGIN=wss://vivic.edsionc.top \
RELAY_PUBLIC_PREFIX=/r \
RELAY_DATA_DIR=./data \
npm start
```

## 生产 systemd 部署

生产环境使用 `DynamicUser=yes` 与 `StateDirectory=vivic-relay`，systemd 会自动分配隔离服务账号并创建可写的 `/var/lib/vivic-relay`（无需手工建用户或 `chown`）：

```ini
[Unit]
Description=Vivic Public Remote Relay
After=network.target

[Service]
Type=simple
DynamicUser=yes
WorkingDirectory=/opt/vivic-relay
Environment=NODE_ENV=production
Environment=RELAY_HOST=127.0.0.1
Environment=RELAY_PORT=18798
Environment=RELAY_PUBLIC_ORIGIN=wss://vivic.edsionc.top
Environment=RELAY_PUBLIC_PREFIX=/r
Environment=RELAY_DATA_DIR=/var/lib/vivic-relay
ExecStart=/opt/node-v24.19.0/bin/node src/server.ts
Restart=always
RestartSec=2
UMask=0077
StateDirectory=vivic-relay
StateDirectoryMode=0700
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
MemoryMax=300M

[Install]
WantedBy=multi-user.target
```

## 常用环境变量

- `RELAY_HOST`：监听地址，默认 `127.0.0.1`（前置 Nginx / Caddy 反代）。
- `RELAY_PORT`：监听端口，默认 `18798`。
- `RELAY_PUBLIC_ORIGIN`：对外公网源地址，默认 `wss://vivic.edsionc.top`。
- `RELAY_PUBLIC_PREFIX`：公网路径前缀，默认 `/r`。
- `RELAY_DATA_DIR`：通道凭证哈希持久化目录，默认 `./data`。
- `RELAY_REGISTER_TOKEN`：可选私有注册令牌；留空则开放零配置注册（带单 IP 限频与并发上限保护）。
- `RELAY_TRUST_PROXY`：默认 `true`（仅在来源为回环地址时信任反代覆盖的 `X-Real-IP` / `X-Forwarded-For`）。
