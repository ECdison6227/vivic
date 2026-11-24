# Vivic Space

## 安装

在本目录使用 OpenClaw 2026.11.7 安装并启用插件。

```sh
openclaw plugins install --link "$PWD"
```

## 配置

默认监听 `0.0.0.0:19310`。要更换监听地址或端口，在 OpenClaw 配置中设置以下字段。

```json
{
  "plugins": {
    "entries": {
      "vivic-space": {
        "enabled": true,
        "config": { "host": "0.0.0.0", "port": 19310 }
      }
    }
  }
}
```

在大屏浏览器打开 `http://电脑的局域网地址:19310/space/`。在所有者的 OpenClaw 对话中提供屏上的六位配对码，让它调用 `vivic_space_pair` 批准。

三款字体和 Lucide 图标（含上游 Feather）的版权与许可全文随插件提供，见[第三方素材许可](space/LICENSES.txt)。运行中的大屏也可通过 `/space/LICENSES.txt` 查看。

## 自测

```sh
node scripts/selftest.mjs
```
