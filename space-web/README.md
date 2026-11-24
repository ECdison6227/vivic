# Vivic Space 大屏

`apps/web/display.html` 启动大屏配对、卡片展示和字幕。`packages/contracts` 提供大屏卡片的数据结构与校验。

在 `apps/web` 运行 `pnpm test` 执行测试，运行 `pnpm build:display` 检查类型并生成 `dist-display/`。将整个输出目录的内容复制到仓库的 `plugins/space/space/` 后，OpenClaw 插件即可在 `/space/` 提供大屏。

字体、图标及背景来源见[素材说明](LICENSES.md)。
