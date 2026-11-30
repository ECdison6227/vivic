# 回答测评

检查主助手的回答好不好用：先给结论、长度合适、该出卡片时出对的卡片、不乱建首页面板、提醒和待办真的建对。分两种：离线回放（不连网关，秒级）和连真实网关的测评（真的问模型，几十分钟）。

## 一览

- **做什么**：用固定题库考主助手，按效果判分，写成报告；回答整理插件 [vivic-replies](../plugins/replies/README.md) 改动后用它看分数涨跌。
- **入口**：真实测评 `run.mjs`；离线回放 `replay.mjs`；判分规则 `score.mjs`；测前预置和测后清理 `state.mjs`；网关断线重连 `gateway.mjs`；报告 `report.mjs`。
- **对外接口**：无。`run.mjs`、`score.mjs`、`report.mjs`、`replay.mjs` 导出的函数被 `plugins/replies/test/` 的测试直接引用，改函数名或参数要一起改那边。
- **本地跑和测**：仓库根目录 `node evals/replay.mjs` 离线回放；`node evals/run.mjs` 跑真实测评，`--only 1,2,3` 只跑部分题。这些脚本的单元测试在 `plugins/replies` 里（`node --test`），根目录 `npm test` 会跑到。
- **常改的地方**：加题、改期待：`hark-20.json`；判分标准和不通过理由：`score.mjs`（`gradingReasons`）；某题要先建什么、测完清什么：`state.mjs`。
- **依赖与版本**：Node.js ≥ 24，无第三方依赖。真实测评固定调用 `~/.vivic-lab/openclaw/bin/openclaw`（换路径改 `run.mjs` 开头的 `bin`），连一台专供测评的 OpenClaw 网关（`--profile vivic`，状态目录默认 `~/.openclaw-vivic`），装好 vivic 插件、登录好模型、时区 `Asia/Shanghai`。

## 文件

| 文件 | 内容 |
| --- | --- |
| `hark-20.json` | 题库，21 题。每题 `id`、`say`（用户原话）、`expect`（期待的回答形态）、`tests`（考什么） |
| `model-bench-replies.json` | 四个模型共 80 个历史回答的判分特征（不存回答原文），给离线回放用 |
| `report.md` | 最近一次真实测评的分数和每题不通过理由，会被下一次运行覆盖 |
| `astra-baseline.md` | 早先留下的一份基线成绩，用来对比 |

## 真实测评要注意

- 测评独占测试网关：同时有人在这台网关上实测，结果会互相干扰。
- 每题新建独立会话；会建卡片、提醒的题，先拍快照，测完只删本题建的东西，原有记录有变化就判失败。
- 网关重启或断线时脚本每 3 秒重试，Ctrl-C 停止；已发出的请求会按原会话取回终稿，取不回记“未测得”。
- 环境变量：`OPENCLAW_STATE_DIR` 指定网关状态目录；`VIVIC_EVAL_REPORT` 指定分数报告文件；`VIVIC_EVAL_DETAIL_DIR` 指定详细报告目录（默认 `~/.agent-runs/vivic/evals/`，要放在仓库外，里面有回答原文）。

每题的预置、权限和清理细节见 [回答整理插件](../plugins/replies/README.md) 的「离线测试和真实测评」。
