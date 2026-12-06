#!/usr/bin/env node
import { runPair, SetupStepError } from './lib/setup-steps.mjs';

const args = process.argv.slice(2);
let dryRun = false;
let owner = false;

for (const arg of args) {
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--owner') {
    owner = true;
  } else if (arg === '-h' || arg === '--help') {
    console.log('用法：npm run pair [-- --owner] [-- --dry-run]\n');
    console.log('默认生成其他手机的受限配对二维码（不能改设置）；加 --owner 生成主人手机完整权限配对二维码。');
    console.log('若本机远程中继在线，会自动生成支持异地 4G/5G 扫码的公网配对二维码；大屏请直接打开网关的 /space/ 页面。');
    console.log('  --owner    生成主人设备完整权限配对码。');
    console.log('  --dry-run  只打印将要执行的命令，不实际运行。');
    process.exit(0);
  } else {
    console.error(`不支持的参数：${arg}\n用法：npm run pair [-- --owner] [-- --dry-run]`);
    process.exit(1);
  }
}

try {
  await runPair({ dryRun, owner });
} catch (err) {
  if (err instanceof SetupStepError) {
    if (!err.logged) console.error(err.format());
    process.exitCode = err.exitCode || 1;
  } else {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
