#!/usr/bin/env node
import { runSetup, runVoiceKey, SetupStepError } from './lib/setup-steps.mjs';

const args = process.argv.slice(2);
let dryRun = false;
let yes = false;
let voiceKey = false;

for (const arg of args) {
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--voice-key') {
    voiceKey = true;
  } else if (arg === '--yes' || arg === '-y') {
    yes = true;
  } else if (arg === '-h' || arg === '--help') {
    console.log('用法：npm run setup [-- --yes] [-- --dry-run] 或 npm run voice-key [-- --dry-run]\n');
    console.log('在终端里引导安装 Vivic 插件、搬入旧版资料、补齐默认设置，并生成手机配对码。');
    console.log('  --yes, -y  跳过插件安装确认和试用结束后的语音密钥提问。');
    console.log('  --voice-key  单独填写或更换语音密钥，也可运行 npm run voice-key。');
    console.log('  --dry-run  只打印将要执行的命令，不实际运行（不受交互终端限制）。');
    process.exit(0);
  } else {
    console.error(`不支持的参数：${arg}\n用法：npm run setup [-- --yes] [-- --dry-run] 或 npm run voice-key [-- --dry-run]`);
    process.exit(1);
  }
}

try {
  if (voiceKey) await runVoiceKey({ dryRun });
  else await runSetup({ dryRun, yes });
} catch (err) {
  if (err instanceof SetupStepError) {
    if (!err.logged) console.error(err.format());
    process.exitCode = err.exitCode || 1;
  } else {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
