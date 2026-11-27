#!/usr/bin/env node
import { runSetup, SetupStepError } from './lib/setup-steps.mjs';

const args = process.argv.slice(2);
let dryRun = false;
let yes = false;

for (const arg of args) {
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--yes' || arg === '-y') {
    yes = true;
  } else if (arg === '-h' || arg === '--help') {
    console.log('用法：npm run setup [-- --yes] [-- --dry-run]\n');
    console.log('在终端里引导安装 Vivic 插件、搬入旧版资料、补齐默认设置，并生成手机配对码。');
    console.log('  --yes, -y  只跳过安装插件前的那一次确认（仍需在交互终端里运行）。');
    console.log('  --dry-run  只打印将要执行的命令，不实际运行（不受交互终端限制）。');
    process.exit(0);
  } else {
    console.error(`不支持的参数：${arg}\n用法：npm run setup [-- --yes] [-- --dry-run]`);
    process.exit(1);
  }
}

try {
  await runSetup({ dryRun, yes });
} catch (err) {
  if (err instanceof SetupStepError) {
    if (!err.logged) console.error(err.format());
    process.exitCode = err.exitCode || 1;
  } else {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
