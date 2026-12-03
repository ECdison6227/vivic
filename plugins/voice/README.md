# Vivic Voice

插件 `vivic-voice` 让 OpenClaw 的实时语音（Talk）连到 Vivic Live 语音服务。

## 一览

- **做什么**：注册实时语音提供方 `vivic`，把手机或浏览器的语音经网关转到 Vivic Live，并把助手的工具调用和回答接回来。
- **入口**：`index.js` → `src/provider.js`；连接和音频转发 `src/bridge.js`、`src/output.js`，工具转接 `src/tools.js`。
- **对外接口**：实时语音提供方编号 `vivic`，默认模型 `duplex-live-1`（`openclaw.plugin.json`），默认地址 `wss://edsionc.top/duplex/v1/realtime`（环境变量 `VIVIC_VOICE_URL` 可改）。不注册聊天工具。服务端协议见 [Vivic Live](../../services/vivic-live/README.md)。
- **本地跑和测**：`node --test`；拿一段录音直连语音服务：见下文「自测」。
- **常改的地方**：怎么连服务、传什么参数：`src/provider.js`；音频和事件转发：`src/bridge.js`。
- **依赖与版本**：Node.js ≥ 24；OpenClaw ≥ 2026.9.5（安装向导要求 2026.11.10）；语音密钥 `VIVIC_VOICE_KEY`（环境变量或配置）。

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

手机通话界面尚未展示卡片，插件默认关闭推卡片，以便用户直接听到数字和步骤。可在同一位置配置 `"cards": true` 启用服务端推卡。插件只向本次通话的诊断回调提供卡片编号。

通话中口头换声只对当次通话生效。要更改长期默认音色，由主人在网关配置的同一位置设置 `"speaker": "zh_female_vv_uranus_bigtts"`。每次通话开始时，插件都会向语音服务请求这个音色。未配置音色或服务端不支持所选音色时，通话使用服务端默认音色。

## 自测

让当前终端也能读取 `VIVIC_VOICE_KEY`，在插件目录执行：

```sh
node scripts/selftest.mjs "/path/to/录音.wav"
```

使用含有一句问话的 16 位整数 PCM WAV 录音，支持单声道和立体声，采样率为 8 至 192 千赫。脚本直接连接语音服务，打印实时转写和收到的回复音频字节数。最长运行 30 秒，收到回复音频时退出码为 0。
