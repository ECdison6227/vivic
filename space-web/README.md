# Vivic Space 大屏网页

电视、电视棒或任意浏览器打开的首页：配对后显示助手生成的卡片、时钟、背景动效和字幕。构建结果放进大屏插件 `vivic-space`，由 OpenClaw 网关在 `/space/` 提供。

## 一览

- **做什么**：大屏配对（显示二维码，手机扫码确认）、展示卡片和舞台、实时字幕、按昼夜切换深浅色。只读不写：卡片由助手通过插件生成。
- **入口**：`apps/web/display.html` → `apps/web/src/display/core/main.tsx`。卡片渲染 `src/cards/`，舞台（时钟、背景、光球、字幕）`src/stage/`，和插件同步 `src/sync/`，动效 `src/motion/`。`packages/contracts` 是卡片数据结构与校验，插件和网页共用。
- **对外接口**：不提供接口，只调用大屏插件的 `/space/api/display/*`（配对和状态）和 `/space/api/cards`、`/space/api/cards/stream`（卡片快照和事件流）。字段见 [大屏插件](../plugins/space/README.md) 和 [卡片约定](../docs/cards-protocol.md)。
- **本地跑和测**：在 `space-web/` 执行 `pnpm install`；进 `apps/web` 后 `pnpm dev` 调试、`pnpm test` 跑测试、`pnpm build:display` 检查类型并生成 `dist-display/`。在根目录运行 `npm run test:display` 可重新构建，再运行 `node scripts/check-display-dist.mjs` 核对发布目录。
- **常改的地方**：卡片长相 `apps/web/src/cards/`；首页布局和舞台 `apps/web/src/stage/`、`src/canvas/`；显示偏好（深浅色、字幕、动效强弱、白天时段）`apps/web/src/sync/protocol.ts`；卡片字段 `packages/contracts/src/`（改了要同步插件，见 [卡片约定](../docs/cards-protocol.md)）。
- **依赖与版本**：pnpm 12.11.2（`packageManager` 字段）、React 19、Vite 8、zod 4、vitest。构建时额外出一份兼容旧电视的版本（Chrome ≥ 52、安卓 ≥ 7，`vite.display.config.ts`）。

## 发布到插件

构建后在仓库根目录同步发布文件，OpenClaw 插件即可在 `/space/` 提供大屏：

```sh
rsync -a --checksum --delete space-web/apps/web/dist-display/ plugins/space/space/
```

`plugins/space/space/` 必须和构建结果逐文件相同，可在根目录运行 `node scripts/check-display-dist.mjs` 核对。

## 本地调试

`pnpm dev` 打开 `/space/display.html`，配对、状态和事件流默认转发到本机网关 `http://127.0.0.1:18789/space/api/`。安装向导默认给网关开了加密连接，这时要改成 `SPACE_PLUGIN_ORIGIN=https://127.0.0.1:18789 pnpm dev`（转发不校验网关的自签证书）。网关在别的地址时同样用 `SPACE_PLUGIN_ORIGIN` 指定。

## 素材

字体只用开源授权的（Inter、Instrument Serif、JetBrains Mono），来源和授权见 [素材说明](LICENSES.md)。构建时 `build/check-display-licenses.mjs` 和根目录的素材检查会拦住未登记或禁用的素材。
