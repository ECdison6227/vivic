## 安装

在已安装 OpenClaw 2026.9.5 和 Node.js 24 的机器上，进入本插件目录执行：

```sh
openclaw plugins install .
openclaw plugins enable vivic-voice
```

如果网关设置了 `plugins.allow`，将 `vivic-voice` 加入现有名单。

## 配置 Talk

将以下配置合并到 OpenClaw 配置文件，并让网关进程可以读取环境变量 `VIVIC_VOICE_KEY`。重新启动网关后，在浏览器或安卓设备打开 Talk。

```json
{
  "talk": {
    "realtime": {
      "mode": "realtime",
      "provider": "vivic",
      "transport": "gateway-relay",
      "brain": "agent-consult",
      "consultRouting": "provider-direct",
      "providers": {
        "vivic": {
          "apiKey": { "source": "env", "provider": "default", "id": "VIVIC_VOICE_KEY" },
          "model": "duplex-live-1",
          "url": "wss://edsionc.top/duplex/v1/realtime"
        }
      }
    }
  }
}
```

省略 `apiKey` 时使用环境变量 `VIVIC_VOICE_KEY`。示例中的模型和地址都是默认值（地址也可通过环境变量 `VIVIC_VOICE_URL` 覆盖）。可在同一位置添加 `voice`，例如 `"voice": "语速稍慢，语气自然"`，插件会通过角色提示把这一声音偏好传给语音服务。

## 自测

让当前终端也能读取 `VIVIC_VOICE_KEY`，在插件目录执行：

```sh
node scripts/selftest.mjs "/path/to/录音.wav"
```

使用含有一句问话的 16 位整数 PCM WAV 录音，支持单声道和立体声，采样率为 8 至 192 千赫。脚本直接连接语音服务，打印实时转写和收到的回复音频字节数。最长运行 30 秒，收到回复音频时退出码为 0。
