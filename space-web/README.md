# Vivic Space 大屏

`apps/web/display.html` 启动大屏配对、卡片展示和字幕。`packages/contracts` 提供大屏卡片的数据结构与校验。

在 `apps/web` 运行 `pnpm test` 执行测试，运行 `pnpm build:display` 检查类型并生成 `dist-display/`。在仓库根目录运行 `rsync -a --checksum --delete space-web/apps/web/dist-display/ plugins/space/space/` 同步发布文件，OpenClaw 插件即可在 `/space/` 提供大屏。根目录的 `npm test` 会重新构建并逐文件核对发布目录。

在 `apps/web` 运行 `pnpm dev` 调试大屏。配对、状态和事件流默认转发到本机 Gateway 的 `http://127.0.0.1:18789/space/api/`。Gateway 使用其他地址时，启动前设置 `SPACE_PLUGIN_ORIGIN`，例如 `http://127.0.0.1:19000`。

字体、图标及背景来源见[素材说明](LICENSES.md)。
