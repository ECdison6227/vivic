# Vivic Voice

插件 `vivic-voice` 让 OpenClaw 的实时语音（Talk）连到 Vivic Live 语音服务。

建立通话时，插件把原始指令、声音偏好和先说结论的短句规则发给所配置的语音服务。网关状态目录中如有六小时内的 `vivic-device-context.json`，还会带上手机实况，包括授权范围内的位置、时间、日程和待办。关闭定位并上报后，新通话不再带位置。

## 一览

- **做什么**：注册实时语音提供方 `vivic`，把手机或浏览器的语音经网关转到 Vivic Live，并把助手的工具调用和回答接回来。
- **入口**：`index.js` → `src/provider.js`；连接和音频转发 `src/bridge.js`、`src/output.js`，工具转接 `src/tools.js`。
- **对外接口**：实时语音提供方编号 `vivic`，默认模型 `duplex-live-1`（`openclaw.plugin.json`），默认地址 `wss://example.com/duplex/v1/realtime`（环境变量 `VIVIC_VOICE_URL` 可改）。不注册聊天工具。服务端协议见 [Vivic Live](../../services/vivic-live/README.md)。
- **本地跑和测**：`node --test`；拿一段录音直连语音服务：见下文「自测」。
- **常改的地方**：怎么连服务、传什么参数：`src/provider.js`；音频和事件转发：`src/bridge.js`。
- **依赖与版本**：Node.js ≥ 24；OpenClaw ≥ 2026.9.5（安装向导要求 2026.11.10）；语音密钥 `VIVIC_VOICE_KEY`（环境变量或配置）。

## 语音服务升级顺序

本版插件按手机播放回执逐句保存普通口播，要求连接的 `vivic-live` 支持 `response.audio.context.char_offset` 和 `output.transcript.checkpoint`。旧服务缺少句末位置时，中途挂断可能丢失已经听完的句子。

默认线上服务和自建服务都要先升级语音服务。用本版插件试打一通电话，让助手说两句，手机播完第一句后立即挂断。确认聊天历史恰好保留第一句，再升级用户侧插件或发布一键安装包。

## 安装试用

一键安装时，向导通过 `POST /v1/trial/install` 领取 `vt_` 开头的语音凭证，只将密钥写入 Talk 配置。重跑时若密钥与服务地址冲突，向导直接提示修复。继续使用原试用凭证时，通过 `GET /v1/trial/install/status` 查余额。插件从网关携带 Bearer 凭证拨号，保留客户端工具、委派和卡片。试用凭证只允许连接 `wss://example.com/duplex/v1/realtime`（443 端口）。本机测试和其他自建服务须使用该服务的密钥。可通过 `VIVIC_VOICE_URL` 配置地址，运行 `cd ~/Vivic && npm run voice-key` 填写该服务的密钥。

握手拒绝原因取自 `X-Vivic-Error-Code`，通话结束原因取自 `session.closing.data.code`。插件按约定的错误码显示中文提示，包括试用用完、到期、失效、并发、全站名额和单通时限。具体取值与服务端限额见[语音接口约定](../../docs/dev/interfaces.md#安装试用)。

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
          "url": "wss://example.com/duplex/v1/realtime"
        }
      }
    }
  }
}
```

拨号时先选正式密钥，只有试用凭证时才选试用。两类密钥各自按 Talk 配置、插件配置、网关环境变量 `VIVIC_VOICE_KEY` 的顺序查找。地址依次取 Talk 配置、插件配置、网关环境变量 `VIVIC_VOICE_URL` 和默认地址。如果正式密钥替代了前面找到的试用凭证，插件会从正式密钥所在的位置往后查找地址，前面填过的地址与它不一致时会在拨号前提示统一设置。

遇到地址冲突可运行 `npm run voice-key`，也可在安装向导第 6 步按提示修复。两处都会核对地址。从试用换成正式密钥时，即使只有一个自建地址，也要选择新密钥对应的服务。已在 Talk 中配好正式密钥和唯一自建地址的用户可以直接换钥。需要选址时，选定的地址和密钥会一起保存，直接回车可取消。手动填写试用凭证时只能确认官方入口。

可在 Talk 或插件配置中添加 `voice`，例如 `"voice": "语速稍慢，语气自然"`，插件会通过角色提示把这一声音偏好传给语音服务。

手机通话界面会实时显示卡片，挂断后卡片留在聊天记录。推卡默认开启，可在同一位置配置 `"cards": false` 关闭。

通话中口头换声只对当次通话生效。要更改长期默认音色，由主人在网关配置的同一位置设置 `"speaker": "multi_female_vv_v3_uranus_bigtts"`。每次通话开始时，插件都会向语音服务请求这个音色。未配置音色或服务端不支持所选音色时，通话使用服务端默认音色。

## 自测

让当前终端也能读取 `VIVIC_VOICE_KEY`，在插件目录执行：

```sh
node scripts/selftest.mjs "/path/to/录音.wav"
```

使用含有一句问话的 16 位整数 PCM WAV 录音，支持单声道和立体声，采样率为 8 至 192 千赫。脚本直接连接语音服务，打印实时转写和收到的回复音频字节数。最长运行 30 秒，收到回复音频时退出码为 0。
