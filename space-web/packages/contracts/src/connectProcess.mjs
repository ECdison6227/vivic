import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const packEnv = (env) => {
  const allowed = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER"]) {
    if (env[key] !== undefined) allowed[key] = env[key];
  }
  return allowed;
};

export const findExecutable = (name, env = process.env) => {
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const full = path.resolve(dir, name);
    try {
      if (!fs.statSync(full).isFile()) continue;
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch { /* next PATH entry */ }
  }
  return undefined;
};

export const runPackCli = (bin, args, timeoutMs) => new Promise((resolve, reject) => {
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: packEnv(process.env), shell: false });
  let output = "";
  let tail = Buffer.alloc(0);
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    reject(new Error("超时"));
  }, timeoutMs);
  child.stdout.setEncoding("utf8").on("data", chunk => {
    if (output.length < 2_000_000) output += chunk.slice(0, 2_000_000 - output.length);
  });
  child.stderr.on("data", chunk => { tail = Buffer.concat([tail, chunk.subarray(-2048)]).subarray(-2048); });
  child.on("error", error => { clearTimeout(timer); reject(error); });
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    if (code === 0) resolve(output);
    else reject(new Error(`命令退出 ${code ?? signal}：${tail.toString("utf8").trim().slice(-60)}`));
  });
});
