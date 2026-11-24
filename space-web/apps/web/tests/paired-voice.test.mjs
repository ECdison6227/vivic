import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const coreRoot = process.env.VIVIC_CORE_CLI;
const dist = process.env.VIVIC_WEB_DIST || fileURLToPath(new URL("../dist-web", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };

async function until(predicate, message) {
  const deadline = Date.now() + 6_000;
  do {
    const value = await predicate();
    if (value) return value;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail(message);
}

async function fakeMic(file) {
  const rate = 48_000, bytes = rate * 4;
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF"); wav.writeUInt32LE(36 + bytes, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(bytes, 40);
  for (let i = 0; i < bytes / 2; i++) wav.writeInt16LE(Math.round(8000 * Math.sin(i * 440 * 2 * Math.PI / rate)), 44 + 2 * i);
  await writeFile(file, wav);
}

test("built paired browser streams fake microphone audio and reports actual playback to Core and MOSS", {
  skip: !coreRoot && "Set VIVIC_CORE_CLI to the Core checkout's cli directory",
  timeout: 90_000,
}, async t => {
  const home = await mkdtemp(join(process.env.VIVIC_E2E_TMP || tmpdir(), "vivic-web-voice-"));
  process.env.VIVICLOUD_HOME = home;
  delete process.env.MOSS_API_KEY;
  const importCore = name => import(pathToFileURL(resolve(coreRoot, "src", name + ".ts")).href);
  const requireCore = createRequire(resolve(coreRoot, "package.json"));
  const { WebSocketServer } = requireCore("ws");
  const { serve } = requireCore("@hono/node-server");
  const { loadConfig, saveConfig } = await importCore("config");
  saveConfig({ ...loadConfig(), push: { mode: "off" }, moss: { apiKey: "fixture" } });
  const { createApp } = await importCore("server");
  const { coreVoiceRelay } = await importCore("voice-context");
  const { db, devices, messages } = await importCore("db");
  const { schedules, fire } = await importCore("schedules");
  const phone = "test-paired-phone";
  devices.add("测试手机", "android", phone);

  const moss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(moss, "listening", { signal: AbortSignal.timeout(5_000) });
  const relay = coreVoiceRelay("ws://127.0.0.1:" + moss.address().port);
  const app = createApp();
  const core = serve({ port: 0, hostname: "127.0.0.1", async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/")) return app.fetch(request, env);
    if (path !== "/" && !/^\/assets\/[\w.-]+$/.test(path)) return new Response(null, { status: 404 });
    const file = join(dist, path === "/" ? "index.html" : path);
    return new Response(await readFile(file), { headers: { "Content-Type": types[extname(file)] || "application/octet-stream" } });
  } });
  core.on("upgrade", (req, socket, head) => { if (!relay.handleUpgrade(req, socket, head)) socket.destroy(); });
  await once(core, "listening", { signal: AbortSignal.timeout(5_000) });
  const origin = "http://127.0.0.1:" + core.address().port;
  let browser;
  t.after(async () => {
    await browser?.close();
    relay.close();
    core.closeAllConnections();
    core.close();
    for (const socket of moss.clients) socket.terminate();
    moss.close();
    db.close();
    await rm(home, { recursive: true, force: true });
  });

  const invite = await fetch(origin + "/api/displays/invite", {
    method: "POST", headers: { Authorization: "Bearer " + phone, "Content-Type": "application/json" }, body: '{"kind":"web"}',
  });
  assert.equal(invite.status, 200);
  const { invite: code } = await invite.json();
  const file = join(home, "microphone.wav");
  await fakeMic(file);
  browser = await chromium.launch({
    executablePath: process.env.VIVIC_E2E_CHROMIUM,
    args: ["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + file],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  page.setDefaultNavigationTimeout(10_000);
  const voiceSockets = [];
  page.on("websocket", socket => { if (new URL(socket.url()).pathname === "/api/voice") voiceSockets.push(socket); });
  await page.addInitScript(() => {
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.voiceProbe = { calls: [], tracks: [], contexts: 0 };
    navigator.mediaDevices.getUserMedia = async constraints => {
      window.voiceProbe.calls.push(constraints);
      const stream = await getUserMedia(constraints);
      window.voiceProbe.tracks.push(...stream.getTracks());
      return stream;
    };
    window.AudioContext = class extends window.AudioContext {
      constructor(options) { super(options); window.voiceProbe.contexts++; }
    };
  });
  await page.goto(origin + "/?invite=" + encodeURIComponent(code));
  const call = page.getByRole("button", { name: "语音", exact: true });
  async function showChat() {
    const expand = page.getByRole("button", { name: "展开对话" });
    await Promise.race([call.waitFor({ state: "visible" }), expand.waitFor({ state: "visible" })]);
    if (await expand.isVisible()) await expand.click();
    await call.waitFor();
  }
  await showChat();
  assert.equal(voiceSockets.length, 0);
  assert.deepEqual(await page.evaluate(() => [window.voiceProbe.calls.length, window.voiceProbe.contexts]), [0, 0]);

  const frames = [];
  const events = [];
  moss.once("connection", up => {
    up.on("message", (raw, binary) => {
      const at = performance.now();
      if (binary) frames.push({ pcm: Buffer.from(raw), at });
      else events.push({ ...JSON.parse(raw.toString()), at });
    });
  });
  const [[up]] = await Promise.all([once(moss, "connection", { signal: AbortSignal.timeout(8_000) }), call.click()]);
  const received = (action, predicate = () => true) => until(() => events.find(e => e.action === action && predicate(e)), "Missing " + action);
  const emit = (action, data = {}) => up.send(JSON.stringify({ action, data }));
  await received("attach_session");
  emit("session_attached");
  const session = await received("session.update");
  assert.ok(!session.session.tools.some(tool => tool.name === "memory_lookup"));
  assert.deepEqual(await page.evaluate(() => [window.voiceProbe.calls.length, window.voiceProbe.contexts]), [0, 2]);
  assert.equal(frames.length, 0);
  emit("session.updated");
  await received("mic_state", e => e.enabled);
  await until(() => frames.length >= 3 && frames.some(frame => frame.pcm.some(byte => byte !== 0)), "Missing fake microphone PCM");
  assert.ok(frames.every(frame => frame.pcm.length === 640));
  assert.equal(await page.evaluate(() => window.voiceProbe.calls[0].audio.echoCancellation), true);
  assert.equal(await page.evaluate(() => window.voiceProbe.calls[0].audio.noiseSuppression), true);

  emit("input.transcript.updated", { turn: 1, text: "临时转写" });
  await page.getByText("临时转写", { exact: false }).waitFor();
  emit("input.transcript.done", { turn: 1, text: "最终转写" });
  emit("output.transcript.done", { run_id: "normal", turn_id: "answer", text: "语音播放成功" });
  const reply = (id, duration) => {
    const ids = { run_id: id, turn_id: "answer" };
    emit("response.audio.started", ids);
    emit("response.audio.context", { ...ids, chunk_id: "first" });
    up.send(Buffer.alloc(96 * duration));
    emit("response.audio.done", ids);
  };
  const before = frames.length;
  const start = performance.now();
  reply("normal", 260);
  const receipt = await received("playback.chunk.completed", e => e.run_id === "normal" && e.chunk_id === "first");
  assert.ok(receipt.at - start >= 250, "Playback acknowledged before the 48 kHz chunk elapsed");
  assert.ok(frames.slice(before).filter(frame => frame.at < receipt.at).length >= 3, "Microphone paused while playing");
  await received("playback.completed", e => e.run_id === "normal");

  reply("interrupted", 1500);
  await page.getByText("Vivic 正在说话", { exact: true }).waitFor();
  await delay(200);
  emit("input.speech.started");
  const stopped = await received("playback.stopped", e => e.run_id === "interrupted");
  assert.ok(stopped.played_audio_ms > 0 && stopped.played_audio_ms < 1500);
  assert.ok(!events.some(e => e.action === "playback.chunk.completed" && e.run_id === "interrupted"));

  await page.getByRole("button", { name: "结束语音通话" }).click();
  await page.getByRole("button", { name: "语音", exact: true }).waitFor();
  assert.equal(voiceSockets.length, 1);
  assert.equal(await page.evaluate(() => window.voiceProbe.tracks[0].readyState), "ended");
  const record = await until(() => {
    const rows = messages.recent("main", 20);
    return rows.length === 1 && JSON.parse(rows[0].meta).voice.ended && JSON.parse(rows[0].meta).voice;
  }, "Core did not persist the completed call");
  assert.equal(record.diagnostics.playback.chunksPlayed, 1);
  assert.equal(record.diagnostics.playback.stoppedRuns, 1);
  assert.ok(record.diagnostics.uplink.audioMs > 0);
  const history = page.getByRole("log").locator(".web-voice-history");
  await history.getByText("语音播放成功", { exact: false }).first().waitFor();
  await history.getByText("查看转写").click();
  await history.getByText("最终转写", { exact: true }).waitFor();
  assert.equal(await history.count(), 1);
  await page.reload();
  await showChat();
  await page.getByRole("log").locator(".web-voice-history").waitFor();
  assert.equal(voiceSockets.length, 1);

  const composer = page.getByRole("textbox", { name: "给 Vivic 发消息" });
  assert.equal(await page.getByRole("button", { name: "开始听写", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "发送", exact: true }).count(), 0);
  await page.route("**/api/transcribe", async route => {
    assert.equal(route.request().method(), "POST");
    await route.fulfill({ json: { text: "这是听写草稿" } });
  });
  const bounds = await call.boundingBox();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.getByText("正在录音", { exact: true }).waitFor();
  await delay(350);
  await page.mouse.up();
  await until(() => composer.inputValue().then(value => value === "这是听写草稿"), "Dictation did not fill the draft");
  assert.equal(voiceSockets.length, 1, "Releasing dictation must not open a call");
  await page.getByRole("button", { name: "发送", exact: true }).waitFor();
  assert.equal(await call.count(), 0);
  assert.equal(await page.getByRole("log").getByText("这是听写草稿").count(), 0, "Dictation must not send automatically");
  assert.equal(await page.evaluate(() => window.voiceProbe.tracks[0].readyState), "ended");
  await composer.fill("");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  assert.equal(await dialog.getByRole("button", { name: "专长", exact: true }).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "提交反馈", exact: true }).count(), 0);
  const search = dialog.getByRole("searchbox", { name: "搜索设置" });
  await search.fill("专长");
  await dialog.getByText("没有与“专长”匹配的设置。").waitFor();
  await search.fill("语音识别");
  await dialog.getByRole("button", { name: "语音识别", exact: true }).waitFor();
  await search.fill("");
  await dialog.getByRole("button", { name: "高级", exact: true }).click();
  await dialog.getByRole("button", { name: "卡片", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "返回", exact: true }).click();
  await dialog.getByRole("button", { name: "关于", exact: true }).click();
  await dialog.getByRole("button", { name: "提交反馈", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "返回", exact: true }).click();

  const remind = schedules.create({ kind: "remind", title: "待触发提醒", prompt: "通知内容", runAt: Date.now() });
  await dialog.getByRole("button", { name: "提醒与定时任务", exact: true }).click();
  const reminderRow = dialog.getByText("待触发提醒", { exact: true });
  await reminderRow.waitFor();
  await fire(remind, () => assert.fail("a reminder must not run the model"));
  await reminderRow.waitFor({ state: "detached", timeout: 5000 });
  assert.equal(await dialog.getByText("已提醒过", { exact: false }).count(), 0);
  assert.equal(messages.recent("main", 20).length, 1);
});
