import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, open, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as OpenCC from 'opencc-js';
import { BailianMeetingAsr, meetingAsrKey } from './live-bailian-asr.js';
import { LocalMeetingAsr } from './live-local-asr.js';
import { fastModelParameters, requestMeetingFastModel, reviseMeetingUtterance } from './meeting-fast-llm.js';
import { countMeaningfulMeetingChars, meetingFocus, MIN_LLM_SUMMARY_SPEECH_CHARS,
  normalizeMeetingTemplate, stripMeetingTimestamps } from './meeting-text.js';
import { fields, HomeError, invalid, unavailable } from './protocol.js';
import { MacAudioClient } from './mac-audio-client.js';
import { MeetingRecording, RECORDINGS_DIR } from './meeting-recording.js';

export { MEETING_TEMPLATES, normalizeMeetingTemplate } from './meeting-text.js';
export { countMeaningfulMeetingChars };
export { fastModelParameters };

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/;
const TODO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const DATED_MEMORY_FILE_RE = /^\d{4}-\d{2}-\d{2}-([a-zA-Z0-9][a-zA-Z0-9_-]{3,63})\.md$/;

const MAX_CHUNKS = 96;
const MAX_CHUNK_RAW_BYTES = 524_288;
const MAX_CHUNK_BASE64_LEN = 768_000;
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
const MAX_ACTIVE_UPLOADS = 8;
const UPLOAD_TTL_MS = 10 * 60 * 1000;
// 冷启动只清理明显过期的孤儿目录：10 分钟 TTL 依赖进程内 updatedAt，重启后无从判断，
// 24 小时给崩溃前未转写完成的录音留足次日重试窗口，代价只是少量磁盘占用。
const ORPHAN_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_SWEEP_INTERVAL_MS = 2 * 60 * 1000;
const MAX_CONCURRENT_TRANSCRIBES = 2;
const MAX_LIVE_RAW_BYTES = 660_000;
const MAX_PCM_BYTES = 64 * 1024;
const STREAM_IDLE_MS = 60_000;
const COMPUTER_IDLE_MS = 2 * 60 * 60 * 1000;
const COMPUTER_ASR_RECONNECT_BASE_MS = 1000;
const COMPUTER_ASR_RECONNECT_MAX_MS = 30_000;
const COMPUTER_ASR_STABLE_RESET_MS = 60_000;
const MAX_LIVE_BASE64_LEN = Math.ceil(MAX_LIVE_RAW_BYTES / 3) * 4;
const MAX_LIVE_QUEUE = 6;
const MAX_LIVE_CACHE = 200;
const LIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const LIVE_WORKER_IDLE_MS = 5 * 60 * 1000;
const LIVE_WORKER_START_TIMEOUT_MS = 20_000;
const LIVE_WORKER_RETRY_MS = 5 * 60 * 1000;
const LIVE_WORKER_STDERR_LINES = 20;
const LIVE_WORKER_SCRIPT = fileURLToPath(new URL('./live-whisper-worker.py', import.meta.url));
const LIVE_PUNCTUATION = new Map([
  [',', '，'], ['?', '？'], ['!', '！'], [':', '：'], [';', '；'],
]);

const MAX_TITLE_CHARS = 120;
const MAX_SPEAKER_ID_CHARS = 32;
const MAX_SPEAKER_LABEL_CHARS = 40;
const MAX_SPEAKER_NAME_CHARS = 40;
const MAX_BRIEF_CHARS = 1_000;
const MAX_SUMMARY_CHARS = 64_000;
const MAX_TRANSCRIPT_CHARS = 240_000;
const MAX_SEGMENTS_COUNT = 4_000;
const MAX_CHAPTERS_COUNT = 60;
const MAX_MINUTES_ITEMS = 100;
const MAX_MARKS_COUNT = 200;
const MAX_OUTLINE_BRANCHES = 6;
const MAX_OUTLINE_ITEMS = 8;
const MAX_OUTLINE_TOPIC_CHARS = 120;
const MAX_OUTLINE_BRANCH_CHARS = 12;
const MAX_OUTLINE_ITEM_CHARS = 40;
const MAX_MINUTES_TEXT_CHARS = 240;
const MAX_DECISION_QUOTE_CHARS = 60;
const MAX_MINUTES_OWNER_CHARS = 80;
const MAX_MINUTES_DUE_CHARS = 120;
const MAX_MARK_TEXT_CHARS = 2_000;
const MAX_DRAFT_EMBEDDED_TRANSCRIPT_CHARS = 36_000;
const MAX_LLM_TRANSCRIPT_CHARS = 60_000;
const LIVE_OUTLINE_TOLERANCE_MS = 1_500;
const MAX_TOOL_TRANSCRIPT_CHARS = 24_000;
const MAX_DURATION_MS = 12 * 60 * 60 * 1000;
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 300_000;
const LIVE_SEGMENT_TIMEOUT_MS = 40_000;
const DEFAULT_LLM_SUMMARY_TIMEOUT_MS = 65_000;
const DEFAULT_WHISPER_BIN = join(homedir(), '.local', 'bin', 'mlx_whisper');
const DEFAULT_WHISPER_MODEL = 'mlx-community/whisper-large-v3-turbo';
const ZH_WHISPER_INITIAL_PROMPT = '以下是普通话中文会议或日常口述记录，请准确转写并加上简体中文标点。';
const DEFAULT_AUTO_MEETING_TITLE_RE = /^会议(?:记录|纪要)\s+(?:\d{1,2}月\d{1,2}日|\d{4}-\d{2}-\d{2})/;

const ALLOWED_MIME_TO_EXT = new Map([
  ['audio/mp4', '.m4a'],
  ['audio/m4a', '.m4a'],
  ['audio/x-m4a', '.m4a'],
  ['audio/aac', '.aac'],
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/mpeg', '.mp3'],
  ['audio/ogg', '.ogg'],
  ['audio/webm', '.webm'],
]);

const ALLOWED_LANGUAGES = new Set(['zh', 'en', 'ja', 'ko', 'auto']);

const SILENCE_HALLUCINATIONS = new Set([
  normalizeHallucinationKey(ZH_WHISPER_INITIAL_PROMPT),
  '优优独播剧场',
  '优优独播剧场yoyotelevisionseriesexclusive',
  '请不吝点赞订阅转发打赏支持明镜与点点栏目',
  '感谢观看',
  '谢谢观看',
  '谢谢收看',
  '感谢收看',
  '字幕由amaraorg社区提供',
  '字幕由amara社区提供',
  'thankyouforwatching',
  'thanksforwatching',
  'subtitlesbytheamaraorgcommunity',
  'subtitlesbyamaraorg',
  'mbc뉴스이덕영입니다',
  '視聴ありがとうございました',
  'ご視聴ありがとうございました',
]);

const ACTION_CUE_RE = /需要|待办|跟进|负责|明天|后天|下周|本周|记得|确认|安排|截止|提交|准备|完成|联系|同步|汇报|上线|修复|发给|核对|todo/i;

const toSimplified = OpenCC.Converter({ from: 'tw', to: 'cn' });
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;

export function toSimplifiedChinese(text) {
  const value = String(text ?? '');
  // 只处理含中文的文本，英文、代码与数字原样保留。
  if (!CJK_RE.test(value)) return value;
  return toSimplified(value);
}

function simplifyTextList(list) {
  if (!Array.isArray(list)) return list;
  return list.map(item => (typeof item === 'string' ? toSimplifiedChinese(item) : item));
}

function expandHome(pathValue) {
  if (typeof pathValue !== 'string' || !pathValue.trim()) return undefined;
  const trimmed = pathValue.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function validateSafeId(value, message) {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw new HomeError('INVALID_REQUEST', message);
  }
  return value;
}

function assertContainedPath(rootDir, targetPath) {
  const rootResolved = resolve(rootDir);
  const targetResolved = resolve(targetPath);
  if (targetResolved !== rootResolved && !targetResolved.startsWith(rootResolved + sep)) {
    throw new HomeError('INVALID_REQUEST', '文件路径越界');
  }
  return targetResolved;
}

export function isShortEnglishAsrNoise(text) {
  const cleaned = String(text ?? '').trim();
  // 只处理纯英文/标点文本：出现中文、数字或其他文字说明是真实内容，绝不误伤。
  const words = cleaned.match(/[A-Za-z]+/g);
  if (!words || words.length > 2) return false;
  if (/[^\x20-\x7E\s]/.test(cleaned)) return false; // 非 ASCII（中文/全角）不算噪词。
  if (words.some(word => word.length > 4)) return false;
  // 静音期无意义噪词黑名单：常见 ASR 幻觉填充音，不含正常英文单词。
  const noise = new Set([
    'um', 'uh', 'er', 'ah', 'eh', 'hm', 'hmm', 'sh', 'uhh', 'umm', 'erm', 'huh',
    'ya', 'yeh', 'la', 'lo', 'zz', 'zzz', 'aah', 'ooh', 'mm', 'nn', 'tt', 'ss',
    'dhh', 'dha', 'oha', 'aha', 'wha', 'uhhh', 'mmm', 'err', 'arh', 'eeh',
  ]);
  return words.every(word => noise.has(word.toLowerCase()));
}

function normalizeHallucinationKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function formatTimestamp(secondsInput) {
  const totalSec = Math.max(0, Math.floor(Number.isFinite(secondsInput) ? secondsInput : 0));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatDurationChinese(durationMs) {
  const totalSec = Math.max(0, Math.round((Number.isFinite(durationMs) ? durationMs : 0) / 1000));
  if (totalSec < 60) return `${totalSec} 秒`;
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  }
  return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
}

function formatShanghaiParts(timestampMs) {
  const date = new Date(Number.isFinite(timestampMs) ? timestampMs : Date.now());
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const map = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    dateTime: `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`,
  };
}

export function filterWhisperSegments(rawSegments, { language } = {}) {
  if (!Array.isArray(rawSegments)) return [];
  const simplify = !language || language === 'auto' || language === 'zh';
  const filtered = [];
  let prevKey = '';
  let repeatCount = 0;

  for (const seg of rawSegments) {
    if (!seg || typeof seg !== 'object') continue;
    let text = String(seg.text ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (simplify) text = toSimplifiedChinese(text);
    if (!text) continue;

    const noSpeechProb = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
    const avgLogprob = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;
    if (noSpeechProb >= 0.78 && !(avgLogprob > -0.35 && text.length >= 8)) continue;
    if (avgLogprob < -1.45 && noSpeechProb >= 0.55) continue;

    // Exclude ASCII/fullwidth/Chinese numerals so spoken IDs & budgets like "1,000,000" or "零零零零零零零零" stay intact.
    const compact = text.replace(/[\s，,。！？!?、\-—…·]/g, '');
    const dominantSingleCharLoop = (() => {
      const m = compact.match(/([^\d０-９零〇一二三四五六七八九十百千万亿两])\1{7,}/u);
      return Boolean(m && m[0].length * 2 >= compact.length);
    })();
    const dominantPhraseLoop = (() => {
      const m = compact.match(/([^\d０-９零〇一二三四五六七八九十百千万亿两]{2,8})\1{4,}/u);
      return Boolean(m && m[0].length * 2 >= compact.length);
    })();
    if (dominantSingleCharLoop || dominantPhraseLoop) continue;

    const normKey = normalizeHallucinationKey(text);
    if (!normKey) continue;
    if (
      SILENCE_HALLUCINATIONS.has(normKey) ||
      /^优优独播剧场/.test(text) ||
      /^字幕\s*(by|提供|制作)/i.test(text)
    ) {
      continue;
    }

    if (normKey === prevKey) {
      repeatCount += 1;
      if (repeatCount >= 2) continue;
    } else {
      prevKey = normKey;
      repeatCount = 0;
    }

    const segOut = {
      start: Number.isFinite(seg.start) ? Math.max(0, seg.start) : 0,
      end: Number.isFinite(seg.end) ? Math.max(0, seg.end) : 0,
      text,
    };
    // 透传可选说话人标识（纯字符串），Whisper 原始输出不带这些字段时结构与旧版完全一致。
    const speakerId = sanitizeSpeakerToken(seg.speakerId, MAX_SPEAKER_ID_CHARS);
    if (speakerId) segOut.speakerId = speakerId;
    const speakerLabel = sanitizeSpeakerToken(seg.speakerLabel, MAX_SPEAKER_LABEL_CHARS);
    if (speakerLabel) segOut.speakerLabel = speakerLabel;
    filtered.push(segOut);
  }
  return filtered;
}

function deriveChapterTitle(text, index) {
  const cleaned = String(text ?? '')
    .replace(/^(?:(?:嗯|啊|呃|那个|然后|就是|所以|但是|其实|那么|好吧|行吧|对对对)[\s，,、。！？!?：:]*)+/, '')
    .trim();
  const firstClause = cleaned.split(/[。！？!?\n；;]/)[0]?.trim() || cleaned;
  if (!firstClause) return `章节 ${index + 1}`;
  if (firstClause.length <= 22) return firstClause;
  return `${firstClause.slice(0, 21).trimEnd()}…`;
}

export function buildMeetingChapters(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const groups = [];
  let current = null;

  for (const seg of segments) {
    const startMs = Math.min(MAX_DURATION_MS, Math.max(0, Math.round(seg.startMs ?? ((seg.start ?? 0) * 1000))));
    const endMs = Math.min(MAX_DURATION_MS, Math.max(startMs, Math.round(seg.endMs ?? ((seg.end ?? seg.start ?? 0) * 1000))));
    const text = String(seg.text ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
    if (!text) continue;

    if (!current) {
      current = { startMs, endMs, texts: [text], charCount: text.length };
      continue;
    }

    const pauseMs = startMs - current.endMs;
    const spanMs = endMs - current.startMs;
    const shouldSplit =
      groups.length < 11 &&
      ((pauseMs >= 8_000 && current.charCount >= 40) ||
        (spanMs >= 150_000 && current.charCount >= 120) ||
        current.charCount >= 260);

    if (shouldSplit) {
      groups.push(current);
      current = { startMs, endMs, texts: [text], charCount: text.length };
    } else {
      current.endMs = Math.max(current.endMs, endMs);
      current.texts.push(text);
      current.charCount += text.length;
    }
  }
  if (current) groups.push(current);

  return groups.slice(0, 12).map((group, idx) => {
    const joined = group.texts.join(' ');
    const summary = joined.length <= 140 ? joined : `${joined.slice(0, 139).trimEnd()}…`;
    return {
      title: deriveChapterTitle(group.texts[0], idx),
      summary,
      startMs: group.startMs,
      endMs: group.endMs,
    };
  });
}

// 说话人标识只保存字符串标签，绝不承载任何生物声纹向量等二进制数据。
function sanitizeSpeakerToken(value, maxLen) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function resolveSpeakerDisplayName(seg, speakerNames) {
  const speakerId = sanitizeSpeakerToken(seg?.speakerId, MAX_SPEAKER_ID_CHARS);
  // 用户填写的改名优先于转写侧默认标签，否则显式传入 speakerNames 将没有任何显示效果。
  if (speakerId && speakerNames && typeof speakerNames === 'object') {
    const customName = sanitizeSpeakerToken(speakerNames[speakerId], MAX_SPEAKER_NAME_CHARS);
    if (customName) return customName;
  }
  const label = sanitizeSpeakerToken(seg?.speakerLabel, MAX_SPEAKER_LABEL_CHARS);
  if (label) return label;
  return undefined;
}

// 转写行格式：有说话人时 `[MM:SS] 显示名：正文`，无说话人时保持旧格式 `[MM:SS] 正文`。
export function formatMeetingTranscriptLine(seg, speakerNames) {
  if (!seg || typeof seg !== 'object') return '';
  const ts = formatTimestamp(seg.start);
  const text = String(seg.text ?? '');
  const displayName = resolveSpeakerDisplayName(seg, speakerNames);
  return displayName ? `[${ts}] ${displayName}：${text}` : `[${ts}] ${text}`;
}

// 汇总不重复说话人（按 speakerId 去重；无 id 时按 label 去重），只含展示信息，不含声纹向量。
export function extractMeetingSpeakers(segments, speakerNames) {
  if (!Array.isArray(segments)) return [];
  const speakers = [];
  const indexById = new Map();
  const indexByLabel = new Map();
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const speakerId = sanitizeSpeakerToken(seg.speakerId, MAX_SPEAKER_ID_CHARS);
    const label = sanitizeSpeakerToken(seg.speakerLabel, MAX_SPEAKER_LABEL_CHARS);
    if (!speakerId && !label) continue;
    let entry;
    if (speakerId && indexById.has(speakerId)) {
      entry = speakers[indexById.get(speakerId)];
    } else if (!speakerId && label && indexByLabel.has(label)) {
      entry = speakers[indexByLabel.get(label)];
    } else {
      entry = {
        ...(speakerId ? { speakerId } : {}),
        ...(label ? { label } : {}),
        segmentCount: 0,
      };
      if (speakerId) {
        const customName = sanitizeSpeakerToken(speakerNames?.[speakerId], MAX_SPEAKER_NAME_CHARS);
        if (customName) entry.customName = customName;
        indexById.set(speakerId, speakers.length);
      }
      if (label && !indexByLabel.has(label)) indexByLabel.set(label, speakers.length);
      speakers.push(entry);
    }
    entry.segmentCount += 1;
  }
  return speakers;
}

function replaceDisplayLabel(text, fromName, toName) {
  if (typeof text !== 'string' || !fromName || !toName || fromName === toName) return text;
  // 只替换说话人标识位置（行首时间戳之后），避免误伤正文中的同名内容。
  const escaped = fromName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(
    new RegExp(`(^\\s*\\[?\\d{1,2}(?::\\d{2}){1,2}\\]?\\s+)${escaped}(?=：)`, 'gmu'),
    (_match, prefix) => `${prefix}${toName}`,
  );
}

// 将用户填写的发言人名字映射安全应用到 segments、transcript 与 summaryMd 的显示标签。
// 返回新对象，不修改入参；映射只做字符串显示替换，不涉及任何声纹数据。
export function applySpeakerNamesToRecord(record, speakerNames) {
  if (!record || typeof record !== 'object') return record;
  const entries = speakerNames && typeof speakerNames === 'object'
    ? Object.entries(speakerNames)
        .map(([speakerId, name]) => [
          sanitizeSpeakerToken(speakerId, MAX_SPEAKER_ID_CHARS),
          sanitizeSpeakerToken(name, MAX_SPEAKER_NAME_CHARS),
        ])
        .filter(([speakerId, name]) => speakerId && name)
    : [];
  if (entries.length === 0) return { ...record };

  const nameById = new Map(entries);
  const next = { ...record };

  if (Array.isArray(record.segments)) {
    next.segments = record.segments.map(seg => {
      if (!seg || typeof seg !== 'object') return seg;
      const speakerId = sanitizeSpeakerToken(seg.speakerId, MAX_SPEAKER_ID_CHARS);
      const customName = speakerId ? nameById.get(speakerId) : undefined;
      if (!customName) return seg;
      return { ...seg, speakerLabel: customName };
    });
  }

  if (typeof record.transcript === 'string' && record.transcript) {
    let transcript = record.transcript;
    for (const [speakerId, customName] of entries) {
      // 优先替换该 id 在逐字稿中实际出现过的原始显示名（label 或 id 本身）。
      const fromNames = new Set();
      if (Array.isArray(record.segments)) {
        for (const seg of record.segments) {
          if (sanitizeSpeakerToken(seg?.speakerId, MAX_SPEAKER_ID_CHARS) !== speakerId) continue;
          const label = sanitizeSpeakerToken(seg?.speakerLabel, MAX_SPEAKER_LABEL_CHARS);
          if (label) fromNames.add(label);
        }
      }
      fromNames.add(speakerId);
      for (const fromName of fromNames) {
        transcript = replaceDisplayLabel(transcript, fromName, customName);
      }
    }
    next.transcript = transcript;
  }

  if (typeof record.summaryMd === 'string' && record.summaryMd) {
    let summaryMd = record.summaryMd;
    for (const [speakerId, customName] of entries) {
      const fromNames = new Set([speakerId]);
      if (Array.isArray(record.segments)) {
        for (const seg of record.segments) {
          if (sanitizeSpeakerToken(seg?.speakerId, MAX_SPEAKER_ID_CHARS) !== speakerId) continue;
          const label = sanitizeSpeakerToken(seg?.speakerLabel, MAX_SPEAKER_LABEL_CHARS);
          if (label) fromNames.add(label);
        }
      }
      for (const fromName of fromNames) {
        summaryMd = replaceDisplayLabel(summaryMd, fromName, customName);
      }
    }
    next.summaryMd = summaryMd;
  }

  return next;
}

function validateStructuredSegments(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_SEGMENTS_COUNT) {
    throw new HomeError('INVALID_REQUEST', '会议逐字稿分段数据格式或数量无效');
  }
  const out = [];
  let totalChars = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new HomeError('INVALID_REQUEST', '会议逐字稿分段项格式无效');
    }
    const startMs = Number(item.startMs);
    const endMs = Number(item.endMs ?? startMs);
    const text = typeof item.text === 'string'
      ? item.text.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim()
      : '';
    if (!Number.isFinite(startMs) || startMs < 0 || startMs > MAX_DURATION_MS || !Number.isFinite(endMs) || endMs < startMs || endMs > MAX_DURATION_MS) {
      throw new HomeError('INVALID_REQUEST', '会议逐字稿时间戳无效');
    }
    if (!text) continue;
    const boundedText = text.length > 2_000 ? text.slice(0, 2_000) : text;
    totalChars += boundedText.length;
    if (totalChars > MAX_TRANSCRIPT_CHARS) break;
    const segOut = { startMs: Math.round(startMs), endMs: Math.round(endMs), text: boundedText };
    // 仅透传经过清洗的说话人字符串标识，不接受对象/数组，杜绝声纹向量等二进制数据落盘。
    const speakerId = sanitizeSpeakerToken(item.speakerId, MAX_SPEAKER_ID_CHARS);
    if (speakerId) segOut.speakerId = speakerId;
    const speakerLabel = sanitizeSpeakerToken(item.speakerLabel, MAX_SPEAKER_LABEL_CHARS);
    if (speakerLabel) segOut.speakerLabel = speakerLabel;
    out.push(segOut);
  }
  return out;
}

function validateStructuredChapters(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_CHAPTERS_COUNT) {
    throw new HomeError('INVALID_REQUEST', '会议章节数据格式或数量无效');
  }
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new HomeError('INVALID_REQUEST', '会议章节项格式无效');
    }
    const startMs = Number(item.startMs);
    const endMs = Number(item.endMs ?? startMs);
    const title = typeof item.title === 'string'
      ? item.title.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 80)
      : '';
    const summary = typeof item.summary === 'string'
      ? item.summary.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 400)
      : '';
    if (!Number.isFinite(startMs) || startMs < 0 || startMs > MAX_DURATION_MS || !Number.isFinite(endMs) || endMs < startMs || endMs > MAX_DURATION_MS) {
      throw new HomeError('INVALID_REQUEST', '会议章节时间戳无效');
    }
    if (!title) continue;
    out.push({ title, summary, startMs: Math.round(startMs), endMs: Math.round(endMs) });
  }
  return out;
}

export function buildMeetingDraft({ title, durationMs, createdAt, segments, speakerNames }) {
  const { dateTime } = formatShanghaiParts(createdAt);
  const cleanedTitle = typeof title === 'string'
    ? title.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
    : '';
  const resolvedTitle = cleanedTitle || `会议纪要 ${dateTime}`;

  const rawSegments = Array.isArray(segments) ? segments : [];
  const maxTsMs = Number.isFinite(durationMs) && durationMs > 0 ? Math.min(MAX_DURATION_MS, Math.round(durationMs)) : MAX_DURATION_MS;
  const structuredSegments = [];
  for (const seg of rawSegments) {
    if (structuredSegments.length >= MAX_SEGMENTS_COUNT) break;
    const text = String(seg?.text ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
    if (!text) continue;
    const rawStart = Math.round((seg.start ?? 0) * 1000);
    const rawEnd = Math.round((seg.end ?? seg.start ?? 0) * 1000);
    const startMs = Math.min(maxTsMs, Math.max(0, Number.isFinite(rawStart) ? rawStart : 0));
    const endMs = Math.min(maxTsMs, Math.max(startMs, Number.isFinite(rawEnd) ? rawEnd : startMs));
    const segOut = { startMs, endMs, text: text.slice(0, 2_000) };
    // 仅保留经过长度与换行清洗的说话人字符串标识；无声纹或其他二进制字段。
    const speakerId = sanitizeSpeakerToken(seg.speakerId, MAX_SPEAKER_ID_CHARS);
    if (speakerId) segOut.speakerId = speakerId;
    const speakerLabel = sanitizeSpeakerToken(seg.speakerLabel, MAX_SPEAKER_LABEL_CHARS);
    if (speakerLabel) segOut.speakerLabel = speakerLabel;
    structuredSegments.push(segOut);
  }
  const chapters = buildMeetingChapters(structuredSegments);
  // 仅在确实存在多名说话人时附带 speakers，单人/无说话人返回结构与旧版完全一致。
  const speakers = extractMeetingSpeakers(structuredSegments, speakerNames);

  const lines = rawSegments.map(seg => formatMeetingTranscriptLine(seg, speakerNames));
  let transcript = lines.join('\n');
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    transcript = `${transcript.slice(0, MAX_TRANSCRIPT_CHARS - 20).trimEnd()}\n…（后续转写已截断）`;
  }

  const keyPoints = [];
  if (rawSegments.length > 0) {
    let bucket = '';
    const flushBucket = () => {
      const trimmed = bucket.trim();
      if (trimmed) keyPoints.push(trimmed);
      bucket = '';
    };
    for (const seg of rawSegments) {
      if (keyPoints.length >= 10) break;
      const next = bucket ? `${bucket} ${seg.text}` : seg.text;
      if (next.length > 140 && bucket) {
        flushBucket();
        if (keyPoints.length >= 10) break;
        bucket = seg.text;
      } else {
        bucket = next;
      }
    }
    if (keyPoints.length < 10) flushBucket();
  }

  const speechDetected = structuredSegments.length > 0;
  const meaningfulChars = countMeaningfulMeetingChars(transcript);
  const lowInfo = meaningfulChars < MIN_LLM_SUMMARY_SPEECH_CHARS;
  const briefLead = keyPoints.slice(0, 2).join(' ');
  const brief = speechDetected
    ? (briefLead.length <= 180 ? briefLead : `${briefLead.slice(0, 179).trimEnd()}…`)
    : '暂未识别到清晰人声，可先回听录音或手动补充会议要点。';

  const actionItems = [];
  const seenActions = new Set();
  for (const seg of rawSegments) {
    if (actionItems.length >= 8) break;
    if (!ACTION_CUE_RE.test(seg.text)) continue;
    const normalized = normalizeHallucinationKey(seg.text);
    if (!normalized || seenActions.has(normalized)) continue;
    seenActions.add(normalized);
    actionItems.push(`${seg.text}（${formatTimestamp(seg.start)}）`);
  }

  const mdParts = [
    `# ${resolvedTitle}`,
    '',
    `- 记录时间：${dateTime}（北京时间）`,
    `- 录音时长：${formatDurationChinese(durationMs)}`,
    '',
    '## 讨论要点',
  ];

  if (keyPoints.length > 0) {
    for (const point of keyPoints) mdParts.push(`- ${point}`);
  } else {
    mdParts.push('- 暂未识别到清晰人声，你可以先回听上方录音，或直接点击全屏编辑补充会议要点。');
  }

  mdParts.push('', '## 待办与跟进');
  if (actionItems.length > 0) {
    for (const item of actionItems) mdParts.push(`- [ ] ${item}`);
  } else {
    mdParts.push('- 本次录音中暂未识别到明确待办。');
  }

  if (transcript) {
    const embedded = transcript.length <= MAX_DRAFT_EMBEDDED_TRANSCRIPT_CHARS
      ? transcript
      : `${transcript.slice(0, MAX_DRAFT_EMBEDDED_TRANSCRIPT_CHARS).trimEnd()}\n\n…（完整转写共 ${transcript.length} 字，确认入库后仍可通过会议检索读取全文）`;
    mdParts.push('', '## 完整转写', '', embedded);
  }

  let summaryMd = mdParts.join('\n');
  if (summaryMd.length > MAX_SUMMARY_CHARS) {
    summaryMd = `${summaryMd.slice(0, MAX_SUMMARY_CHARS - 24).trimEnd()}\n…（纪要内容已截断）`;
  }

  return {
    title: resolvedTitle,
    brief,
    transcript,
    summaryMd,
    segments: structuredSegments,
    chapters,
    segmentCount: structuredSegments.length,
    speechDetected,
    meaningfulChars,
    lowInfo,
    // 仅多说话人时附带；单人/无说话人保持旧返回结构不变。
    ...(speakers.length >= 2 ? { speakers } : {}),
  };
}

export function normalizeLiveChinesePunctuation(text) {
  const value = String(text ?? '');
  return [...value].map((char, index, chars) => {
    const replacement = LIVE_PUNCTUATION.get(char);
    if (!replacement || (!CJK_RE.test(chars[index - 1] ?? '') && !CJK_RE.test(chars[index + 1] ?? ''))) return char;
    return replacement;
  }).join('');
}

export function filterLiveCaptionText(text) {
  const cleaned = String(text ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  return isShortEnglishAsrNoise(cleaned) ? '' : cleaned;
}

function whisperEnv(bin) {
  const pathParts = [dirname(bin), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  if (process.env.PATH) pathParts.push(process.env.PATH);
  return {
    ...process.env,
    PATH: [...new Set(pathParts)].join(':'),
    PYTHONIOENCODING: 'utf-8',
  };
}

function resolveWhisperPython(whisperBin) {
  const bin = whisperBin || process.env.VIVIC_MLX_WHISPER_BIN || DEFAULT_WHISPER_BIN;
  if (!existsSync(bin)) {
    throw new HomeError('TRANSCRIBE_UNAVAILABLE', '本机语音转写引擎未就绪，请先检查电脑端语音转写配置');
  }
  try {
    const fd = openSync(realpathSync(bin), 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      const firstLine = buffer.subarray(0, bytes).toString('utf8').split(/\r?\n/, 1)[0];
      if (!firstLine.startsWith('#!')) throw new Error('missing shebang');
      const command = firstLine.slice(2).trim().split(/\s+/)[0];
      if (!command) throw new Error('missing interpreter');
      return { bin, python: command };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new HomeError('TRANSCRIBE_UNAVAILABLE', '本机语音转写引擎未就绪，请先检查电脑端语音转写配置');
  }
}

export class LiveWhisperPool {
  constructor({
    whisperBin,
    whisperModel,
    fallbackTranscriber = runMlxWhisper,
    timeoutMs = LIVE_SEGMENT_TIMEOUT_MS,
    idleMs = LIVE_WORKER_IDLE_MS,
    spawnImpl = spawn,
    logger,
  } = {}) {
    const resolved = resolveWhisperPython(whisperBin);
    this.whisperBin = resolved.bin;
    this.python = resolved.python;
    this.whisperModel = whisperModel || process.env.VIVIC_MLX_WHISPER_MODEL || DEFAULT_WHISPER_MODEL;
    this.fallbackTranscriber = fallbackTranscriber;
    this.timeoutMs = timeoutMs;
    this.idleMs = idleMs;
    this.spawnImpl = spawnImpl;
    this.logger = logger;
    this.child = undefined;
    this.current = undefined;
    this.queue = [];
    this.nextId = 1;
    this.idleTimer = undefined;
    this.startTimer = undefined;
    this.closing = false;
    this.retryAt = 0;
    this.workerReady = false;
    this.stderrTail = [];
  }

  transcribe(task) {
    if (this.closing) return Promise.reject(new HomeError('UNAVAILABLE', '转写服务已停止'));
    return this.enqueue(task);
  }

  enqueue(task) {
    if (this.queue.length + (this.current ? 1 : 0) >= MAX_LIVE_QUEUE) {
      return Promise.reject(new HomeError('BUSY', '实时转写排队较多，请稍后重试'));
    }
    return new Promise((resolveTask, rejectTask) => {
      this.queue.push({ task, resolveTask, rejectTask });
      this.pump();
    });
  }

  logWorkerFailure(message) {
    this.logger?.warn?.([message, ...this.stderrTail].join('\n'));
  }

  workerUnavailable(message) {
    this.logWorkerFailure(message);
    this.retryAt = Date.now() + LIVE_WORKER_RETRY_MS;
    this.stopChild();
    this.fallbackNext();
  }

  clearIdleTimer() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  scheduleIdleExit() {
    this.clearIdleTimer();
    if (!this.child || this.current || this.queue.length > 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.current && this.queue.length === 0) this.stopChild();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  startChild() {
    if (this.child || this.closing) return;
    this.clearIdleTimer();
    this.stderrTail = [];
    let child;
    try {
      child = this.spawnImpl(this.python, [LIVE_WORKER_SCRIPT, this.whisperModel], {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: { ...whisperEnv(this.whisperBin), PYTHONUNBUFFERED: '1' },
      });
    } catch (err) {
      this.workerUnavailable(`实时转写进程启动失败（${err.code ?? err.name}）`);
      return;
    }
    this.child = child;
    this.startTimer = setTimeout(() => {
      if (this.child === child && !this.workerReady) this.workerUnavailable('实时转写进程启动超时');
    }, LIVE_WORKER_START_TIMEOUT_MS);
    this.startTimer.unref();
    const onFailure = message => {
      if (this.child !== child) return;
      if (this.workerReady) this.failChild(new HomeError('TRANSCRIBE_FAILED', message));
      else this.workerUnavailable(message);
    };
    child.once('error', () => onFailure('实时转写进程连接中断，请稍后重试'));
    child.once('close', () => onFailure('实时转写进程意外退出，请稍后重试'));
    if (child.stderr) {
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', line => {
        if (this.child !== child) return;
        this.stderrTail.push(line.slice(-1000));
        if (this.stderrTail.length > LIVE_WORKER_STDERR_LINES) this.stderrTail.shift();
      });
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => this.onWorkerLine(child, line));
    child.stdin.on('error', () => onFailure('实时转写进程连接中断，请稍后重试'));
  }

  failPending(error) {
    this.clearIdleTimer();
    clearTimeout(this.startTimer);
    clearTimeout(this.current?.timer);
    clearTimeout(this.current?.fallbackTimer);
    const current = this.current;
    this.current = undefined;
    current?.rejectTask(error);
    this.rejectAll(error);
  }

  failChild(error) {
    this.logWorkerFailure(error.message);
    const child = this.child;
    this.child = undefined;
    this.workerReady = false;
    this.failPending(error);
    if (child) killProcessGroup(child, 'SIGTERM');
  }

  rejectAll(error) {
    const pending = this.queue.splice(0);
    for (const item of pending) item.rejectTask(error);
  }

  async fallbackNext() {
    const item = this.queue.shift();
    if (!item) return;
    this.current = item;
    try {
      const outDir = `${item.task.path}-out`;
      await mkdir(outDir, { recursive: true, mode: 0o700 });
      let result;
      try {
        result = await this.fallbackTranscriber({
          ...item.task,
          audioPath: item.task.path,
          outDir,
          whisperBin: this.whisperBin,
          whisperModel: this.whisperModel,
          timeoutMs: this.timeoutMs,
          signal: item.task.signal,
        });
      } finally {
        await rm(outDir, { recursive: true, force: true }).catch(() => {});
      }
      item.resolveTask(result);
    } catch (err) {
      item.rejectTask(err);
    } finally {
      this.current = undefined;
      this.pump();
    }
  }

  pump() {
    if (this.closing || this.current) return;
    if (!this.child) {
      if (!this.queue.length) return;
      if (Date.now() < this.retryAt) this.fallbackNext();
      else this.startChild();
      return;
    }
    if (!this.workerReady) return;
    const item = this.queue.shift();
    if (!item) {
      this.scheduleIdleExit();
      return;
    }
    this.clearIdleTimer();
    clearTimeout(this.startTimer);
    this.startTimer = undefined;
    this.current = item;
    item.timer = setTimeout(() => {
      this.failChild(new HomeError('TRANSCRIBE_FAILED', '实时转写超时，请稍后重试'));
    }, this.timeoutMs);
    item.timer.unref();
    try {
      this.child.stdin.write(`${JSON.stringify({ id: this.nextId, ...item.task })}\n`);
      item.workerId = this.nextId;
      this.nextId += 1;
    } catch {
      this.failChild(new HomeError('TRANSCRIBE_FAILED', '无法发送实时转写任务，请稍后重试'));
    }
  }

  onWorkerLine(child, line) {
    if (this.child !== child) return;
    let result;
    try {
      result = JSON.parse(line);
    } catch {
      this.failChild(new HomeError('TRANSCRIBE_FAILED', '实时转写结果解析失败，请稍后重试'));
      return;
    }
    if (result?.ready === true && !this.workerReady && !this.current) {
      this.workerReady = true;
      this.retryAt = 0;
      clearTimeout(this.startTimer);
      this.pump();
      return;
    }
    if (!this.current || result?.id !== this.current.workerId) {
      this.failChild(new HomeError('TRANSCRIBE_FAILED', '实时转写结果不匹配，请稍后重试'));
      return;
    }
    const item = this.current;
    this.current = undefined;
    clearTimeout(item.timer);
    if (result.ok) item.resolveTask({ segments: result.segments });
    else {
      const message = cleanShortLine(result.error, 200) || '实时转写失败，请稍后重试';
      this.logWorkerFailure(message);
      item.rejectTask(new HomeError('TRANSCRIBE_FAILED', message));
    }
    this.pump();
  }

  stopChild() {
    this.clearIdleTimer();
    clearTimeout(this.startTimer);
    const child = this.child;
    this.child = undefined;
    this.workerReady = false;
    if (child) {
      try { child.stdin.end(); } catch { /* Already closed. */ }
      killProcessGroup(child, 'SIGTERM');
    }
  }

  close() {
    this.closing = true;
    this.failPending(new HomeError('UNAVAILABLE', '转写服务已停止'));
    this.stopChild();
  }
}

function killProcessGroup(child, signal) {
  if (!child?.pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Fall back to direct child kill.
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export function resolveMeetingLlmConfig(config) {
  const providers = config?.models?.providers;
  if (!providers || typeof providers !== 'object') return undefined;
  const primary = config?.agents?.defaults?.model?.primary;
  const fallbacks = Array.isArray(config?.agents?.defaults?.model?.fallbacks)
    ? config.agents.defaults.model.fallbacks
    : [];
  const candidates = [primary, ...fallbacks].filter(ref => typeof ref === 'string' && ref.includes('/'));

  for (const ref of candidates) {
    const slash = ref.indexOf('/');
    const providerKey = ref.slice(0, slash).trim();
    const modelId = ref.slice(slash + 1).trim();
    const provider = providers[providerKey];
    if (!provider || typeof provider !== 'object') continue;
    const baseUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim() : '';
    const api = typeof provider.api === 'string' ? provider.api.trim() : 'openai-completions';
    if (!baseUrl || !modelId || api !== 'openai-completions') continue;
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
    return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model: modelId };
  }
  return undefined;
}

function stripJsonFence(rawText) {
  const trimmed = String(rawText ?? '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) return candidate.slice(start, end + 1);
  return candidate;
}

function cleanShortLine(value, maxLen) {
  if (typeof value !== 'string') return '';
  // 与保存校验一样按 UTF-16 码元限长，切到代理对中间时舍去末尾的高代理。
  return value.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, '');
}

function cleanStringList(raw, maxItems, maxItemLen) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const text = cleanShortLine(typeof item === 'string' ? item : '', maxItemLen)
      .replace(/^[-*•□☐✓\s]+/, '')
      .trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function boundedModelTime(value, maxMs) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(maxMs, Math.max(0, Math.round(numeric)));
}

function nearestOutlineTime(value, availableTimes) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return undefined;
  const ms = Number(value);
  if (!Number.isFinite(ms)) return undefined;
  if (availableTimes.has(ms)) return ms;
  let nearest;
  let distance = LIVE_OUTLINE_TOLERANCE_MS;
  for (const time of availableTimes) {
    const delta = Math.abs(ms - time);
    if (delta < distance || (delta === distance && (nearest === undefined || time < nearest))) {
      nearest = time;
      distance = delta;
    }
  }
  return nearest;
}

export function cleanMeetingOutline(raw, {
  elapsedMs = MAX_DURATION_MS,
  transcript = '',
  previous,
  requireTranscriptTimes = false,
} = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const maxMs = Number.isFinite(elapsedMs) ? Math.min(MAX_DURATION_MS, Math.max(0, Math.round(elapsedMs))) : MAX_DURATION_MS;
  const availableTimes = new Set();
  const timestampRe = /^[ \t]*\[?(\d{1,3}):([0-5]\d)(?::([0-5]\d))?(?:\.(\d{1,3}))?\]?[ \t]+/gm;
  for (const match of String(transcript ?? '').matchAll(timestampRe)) {
    const [first, second, third] = match.slice(1).map(Number);
    const seconds = match[3] === undefined ? first * 60 + second : first * 3600 + second * 60 + third;
    const startMs = seconds * 1000 + Number((match[4] ?? '').padEnd(3, '0'));
    if (startMs <= maxMs) availableTimes.add(startMs);
  }
  for (const branch of previous?.branches ?? []) {
    for (const { atMs } of branch.items) {
      if (Number.isSafeInteger(atMs) && atMs >= 0 && atMs <= maxMs) availableTimes.add(atMs);
    }
  }
  const topic = cleanShortLine(raw.topic, MAX_OUTLINE_TOPIC_CHARS);
  const branches = [];
  for (const rawBranch of Array.isArray(raw.branches) ? raw.branches : []) {
    if (branches.length >= MAX_OUTLINE_BRANCHES) break;
    if (!rawBranch || typeof rawBranch !== 'object' || Array.isArray(rawBranch)) continue;
    const title = cleanShortLine(rawBranch.title, MAX_OUTLINE_BRANCH_CHARS);
    if (!title) continue;
    const items = [];
    for (const rawItem of Array.isArray(rawBranch.items) ? rawBranch.items : []) {
      if (items.length >= MAX_OUTLINE_ITEMS) break;
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const text = cleanShortLine(rawItem.text, MAX_OUTLINE_ITEM_CHARS);
      if (!text) continue;
      const atMs = requireTranscriptTimes
        ? nearestOutlineTime(rawItem.atMs, availableTimes)
        : boundedModelTime(rawItem.atMs, maxMs);
      if (atMs === undefined) continue;
      items.push({ text, atMs });
    }
    if (items.length > 0) {
      const id = cleanShortLine(rawBranch.id, 64);
      branches.push({ ...(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) ? { id } : {}), title, items });
    }
  }
  if (!topic && branches.length === 0) return undefined;
  return { topic, branches };
}

export function cleanMeetingMinutes(raw, { durationMs = MAX_DURATION_MS } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const maxMs = Number.isFinite(durationMs) ? Math.min(MAX_DURATION_MS, Math.max(0, Math.round(durationMs))) : MAX_DURATION_MS;
  const decisions = [];
  const todos = [];
  for (const item of Array.isArray(raw.decisions) ? raw.decisions : []) {
    if (decisions.length >= MAX_MINUTES_ITEMS) break;
    const text = cleanShortLine(typeof item === 'string' ? item : item?.text, MAX_MINUTES_TEXT_CHARS);
    if (!text) continue;
    decisions.push({
      text,
      atMs: boundedModelTime(typeof item === 'string' ? 0 : item?.atMs, maxMs),
      quote: cleanShortLine(typeof item === 'string' ? '' : item?.quote, MAX_DECISION_QUOTE_CHARS),
    });
  }
  for (const item of Array.isArray(raw.actionItems ?? raw.todos) ? (raw.actionItems ?? raw.todos) : []) {
    if (todos.length >= MAX_MINUTES_ITEMS) break;
    const text = cleanShortLine(typeof item === 'string' ? item : item?.text, MAX_MINUTES_TEXT_CHARS);
    if (!text) continue;
    todos.push({
      text,
      atMs: boundedModelTime(typeof item === 'string' ? 0 : item?.atMs, maxMs),
      owner: cleanShortLine(typeof item === 'string' ? '' : item?.owner, MAX_MINUTES_OWNER_CHARS),
      due: cleanShortLine(typeof item === 'string' ? '' : item?.due, MAX_MINUTES_DUE_CHARS),
    });
  }
  return { brief: cleanShortLine(raw.brief, 300), decisions, todos };
}

function validateStructuredMarks(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_MARKS_COUNT) {
    throw new HomeError('INVALID_REQUEST', '用户标记格式或数量无效');
  }
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        !['star', 'note'].includes(item.kind) ||
        !Number.isSafeInteger(item.atMs) || item.atMs < 0 || item.atMs > MAX_DURATION_MS ||
        (item.text !== undefined && (typeof item.text !== 'string' || item.text.length > MAX_MARK_TEXT_CHARS))) {
      throw new HomeError('INVALID_REQUEST', '用户标记项格式、时间或长度无效');
    }
    return { kind: item.kind, atMs: item.atMs, ...(item.text !== undefined ? { text: item.text } : {}) };
  });
}

function validateMeetingMinutes(raw) {
  if (raw === undefined || raw === null) return undefined;
  const invalidMinutes = () => { throw new HomeError('INVALID_REQUEST', '结构化纪要格式或长度无效'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.brief !== 'string' || raw.brief.length > MAX_BRIEF_CHARS ||
      !Array.isArray(raw.decisions) || raw.decisions.length > MAX_MINUTES_ITEMS ||
      !Array.isArray(raw.todos) || raw.todos.length > MAX_MINUTES_ITEMS) invalidMinutes();
  const todoIds = new Set();
  const validItems = (items, kind) => items.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.text !== 'string' ||
        !item.text.trim() || item.text.length > MAX_MINUTES_TEXT_CHARS ||
        !Number.isSafeInteger(item.atMs) || item.atMs < 0 || item.atMs > MAX_DURATION_MS) return false;
    if (kind === 'decision') return typeof item.quote === 'string' && item.quote.length <= MAX_DECISION_QUOTE_CHARS;
    if (item.id !== undefined) {
      if (typeof item.id !== 'string' || !TODO_ID_RE.test(item.id) || todoIds.has(item.id)) return false;
      todoIds.add(item.id);
    }
    return typeof item.owner === 'string' && item.owner.length <= MAX_MINUTES_OWNER_CHARS &&
      typeof item.due === 'string' && item.due.length <= MAX_MINUTES_DUE_CHARS &&
      (item.done === undefined || typeof item.done === 'boolean');
  });
  if (!validItems(raw.decisions, 'decision') || !validItems(raw.todos, 'todo')) invalidMinutes();
  return {
    brief: raw.brief,
    decisions: raw.decisions.map(({ text, atMs, quote }) => ({ text, atMs, quote })),
    todos: raw.todos.map(({ id, text, atMs, owner, due, done }) => ({
      ...(id && { id }), text, atMs, owner, due, ...(done === undefined ? {} : { done }),
    })),
  };
}

function validateMeetingOutline(raw) {
  if (raw === undefined || raw === null) return undefined;
  const invalidOutline = () => { throw new HomeError('INVALID_REQUEST', '会议大纲格式或长度无效'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.topic !== 'string' ||
      raw.topic.length > MAX_OUTLINE_TOPIC_CHARS || !Array.isArray(raw.branches) || raw.branches.length > MAX_OUTLINE_BRANCHES) invalidOutline();
  for (const branch of raw.branches) {
    if (!branch || typeof branch !== 'object' || Array.isArray(branch) || typeof branch.title !== 'string' ||
        !branch.title.trim() || branch.title.length > MAX_OUTLINE_BRANCH_CHARS || !Array.isArray(branch.items) ||
        branch.items.length < 1 || branch.items.length > MAX_OUTLINE_ITEMS) invalidOutline();
    for (const item of branch.items) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.text !== 'string' ||
          !item.text.trim() || item.text.length > MAX_OUTLINE_ITEM_CHARS ||
          !Number.isSafeInteger(item.atMs) || item.atMs < 0 || item.atMs > MAX_DURATION_MS) invalidOutline();
    }
  }
  return {
    topic: raw.topic,
    branches: raw.branches.map(({ id, title, items }) => ({
      ...(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) ? { id } : {}),
      title,
      items: items.map(({ text, atMs }) => ({ text, atMs })),
    })),
  };
}

function meetingTodoLabel(item) {
  return `${item.text}（负责人：${item.owner || '负责人待确认'}；期限：${item.due || '期限待确认'}）`;
}

function parseMeetingTodoRows(summaryMd) {
  const lines = summaryMd.split('\n');
  const rows = [];
  let inTodos = false;
  let hasTodoHeading = false;
  let fence;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence)) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (/^\s*#{1,6}\s/.test(line)) {
      inTodos = /^\s*#{1,6}\s+待办(?:与跟进|事项)?\s*$/.test(line);
      hasTodoHeading ||= inTodos;
      continue;
    }
    const match = line.match(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])\][ \t]+(.+)/);
    if (match) {
      rows.push({
        index,
        inTodos,
        offset: match[1].length,
        done: match[2].toLowerCase() === 'x',
        label: match[3].trim(),
      });
    }
  }
  return { lines, candidates: rows.filter(row => !hasTodoHeading || row.inTodos) };
}

function uniqueIndex(items, predicate) {
  const index = items.findIndex(predicate);
  return index !== -1 && items.findLastIndex(predicate) === index ? index : -1;
}

function matchMeetingTodoRows(rows, todos) {
  const matches = new Map();
  for (const row of rows) {
    const todoIndex = uniqueIndex(todos, item => row.label === meetingTodoLabel(item) || row.label === item.text);
    if (todoIndex < 0) continue;
    const item = todos[todoIndex];
    if (row.label === item.text && (item.owner || item.due)) continue;
    // A repeated label is ambiguous even if one row happens to occur first.
    matches.set(todoIndex, matches.has(todoIndex) ? null : { row, todoIndex, item: todos[todoIndex] });
  }
  return [...matches.values()].filter(Boolean);
}

function cardTodoIndex(row, todos, rows) {
  if (row.meetingTodoId !== undefined && row.todoId !== undefined && row.meetingTodoId !== row.todoId) return -1;
  const id = row.meetingTodoId ?? row.todoId ?? row.id;
  const linked = todos.findIndex(item => item.id && item.id === id);
  if (linked < 0 && (row.meetingTodoId !== undefined || row.todoId !== undefined)) return -1;
  if (linked < 0 && row.atMs === undefined && rows.some(other => other !== row && other?.text === row.text)) return -1;
  const index = linked >= 0 ? linked : uniqueIndex(todos, item =>
    (row.text === item.text || row.text === meetingTodoLabel(item)) &&
    (row.atMs === undefined || row.atMs === item.atMs));
  if (index < 0) return -1;
  const item = todos[index];
  const fullLabel = row.text === meetingTodoLabel(item);
  if (!fullLabel && row.text !== item.text) return -1;
  if (row.atMs !== undefined && row.atMs !== item.atMs) return -1;
  for (const key of ['owner', 'due']) {
    if (row[key] != null && row[key] !== item[key]) return -1;
    if (linked < 0 && !fullLabel && (row[key] ?? '') !== item[key]) return -1;
  }
  return index;
}

function syncMeetingTodos(summaryMd, todos) {
  if (!todos?.some(item => typeof item.done === 'boolean')) return summaryMd;
  const { lines, candidates } = parseMeetingTodoRows(summaryMd);
  for (const { row, item } of matchMeetingTodoRows(candidates, todos)) {
    if (typeof item.done !== 'boolean') continue;
    const line = lines[row.index];
    lines[row.index] = line.slice(0, row.offset) + (item.done ? 'x' : ' ') + line.slice(row.offset + 1);
  }
  return lines.join('\n');
}

function todoConflict() {
  throw new HomeError('CONFLICT', '会议待办已变更，请刷新后再操作');
}

function mergeTodoStates(minutes, existing, summaryMd, { expectedUpdatedAt, minutes: submitted }) {
  const versioned = expectedUpdatedAt !== undefined;
  if (versioned && (!existing || expectedUpdatedAt > existing.updatedAt)) todoConflict();
  const stale = versioned && expectedUpdatedAt < existing.updatedAt;
  const previous = existing?.minutes?.todos;
  if (stale && (minutes?.todos.length ?? 0) !== (previous?.length ?? 0)) todoConflict();
  if (!Array.isArray(previous) || !previous.length || !minutes) return;
  const { todos } = minutes;
  const toggled = new Set(existing.minutes.toggledIndexes);
  const nextToggled = [];
  const { candidates } = parseMeetingTodoRows(summaryMd);
  const checked = new Map(matchMeetingTodoRows(candidates, todos)
    .map(({ row, todoIndex }) => [todoIndex, row.done]));
  const used = new Set();
  for (const [index, item] of todos.entries()) {
    // A legacy phone can omit an ID or reorder the array. Never carry state
    // between two different identified tasks, or guess between identical rows.
    let oldIndex = item.id ? previous.findIndex(old => old.id === item.id) : -1;
    if (oldIndex < 0) {
      const same = old => !(item.id && old.id) && old.text === item.text &&
        old.owner === item.owner && old.due === item.due;
      oldIndex = uniqueIndex(previous, old => same(old) && old.atMs === item.atMs);
      if (oldIndex < 0) oldIndex = uniqueIndex(previous, same);
      if (oldIndex < 0 && previous.some(old => same(old) && old.done)) todoConflict();
    }
    if (oldIndex < 0) {
      if (stale) todoConflict();
      continue;
    }
    if (used.has(oldIndex)) todoConflict();
    used.add(oldIndex);
    const old = previous[oldIndex];
    const box = checked.get(index);
    const requested = submitted ? item.done : box;
    if (stale) {
      if (requested !== undefined && requested !== Boolean(old.done)) todoConflict();
      continue;
    }
    if (old.id) item.id = old.id;
    const wasToggled = toggled.has(oldIndex);
    if (wasToggled) nextToggled.push(index);
    if (versioned) {
      // A current structured edit wins even if the Markdown still shows the old state.
      item.done = requested ?? old.done;
      continue;
    }
    // A legacy full draft can contain two stale copies of a checkbox. A change
    // to just the structured checkbox is still an edit after a card toggle.
    if (wasToggled && !submitted && old.done) continue;
    if (wasToggled && !old.done && item.done && box === true) todoConflict();
    // Duplicate labels cannot identify a single row but can still indicate a stale draft.
    const unchecked = box === false || (box === undefined && candidates.some(row =>
      !row.done && (row.label === item.text || row.label === meetingTodoLabel(item))));
    if (old.done && (item.done === undefined || (!item.done && unchecked))) item.done = true;
    else if (summaryMd !== existing.summaryMd && box !== undefined &&
      Boolean(item.done) === Boolean(old.done) && (box || item.done !== undefined)) item.done = box;
  }
  if (stale) {
    // Preserve the current order, IDs and bindings when merging a title edit.
    minutes.todos = previous;
    if (toggled.size) minutes.toggledIndexes = [...toggled];
    return;
  }
  if (!versioned) {
    for (const index of toggled) {
      if (previous[index]?.done && !used.has(index)) todoConflict();
    }
  }
  if (nextToggled.length) minutes.toggledIndexes = nextToggled;
}

function formatMarksForPrompt(marks) {
  return (marks ?? []).map(mark =>
    `[${formatTimestamp(mark.atMs / 1000)}] ${mark.kind === 'star' ? '标记重点' : '用户笔记'}${mark.text ? `：${mark.text}` : ''}`,
  ).join('\n');
}

function isDefaultAutoTitle(title) {
  const trimmed = cleanShortLine(title, MAX_TITLE_CHARS);
  return !trimmed || DEFAULT_AUTO_MEETING_TITLE_RE.test(trimmed);
}

export function applyLlmMeetingSummary(draft, llmResult, { requestedTitle, durationMs, createdAt, language } = {}) {
  if (!llmResult || typeof llmResult !== 'object') return draft;
  const simplify = !language || language === 'auto' || language === 'zh';
  const normalize = value => {
    const text = String(value ?? '');
    return simplify ? toSimplifiedChinese(text) : text;
  };
  const normalizeList = simplify ? simplifyTextList : (value => value);
  const maxTsMs = Number.isFinite(durationMs) && durationMs > 0 ? Math.min(MAX_DURATION_MS, Math.round(durationMs)) : MAX_DURATION_MS;
  const aiTitle = normalize(cleanShortLine(llmResult.title, 60));
  const resolvedTitle = isDefaultAutoTitle(requestedTitle) && aiTitle ? aiTitle : draft.title;
  const brief = normalize(cleanShortLine(llmResult.brief, 300)) || draft.brief;
  // 行首时间向下取整到秒。按显示的秒找原句，不能按距离吸到上一秒末尾。
  const bySecond = Map.groupBy(draft.segments ?? [], segment => Math.floor(segment.startMs / 1000));
  function normalizeTimedItem(item) {
    if (typeof item === 'string') return normalize(item);
    const result = Object.fromEntries(Object.entries(item ?? {}).map(([key, value]) =>
      [key, typeof value === 'string' ? normalize(value) : value]));
    const rawAtMs = Number(result.atMs ?? NaN);
    const matches = bySecond.get(Math.floor(rawAtMs / 1000));
    if (matches) {
      const excerpt = result.quote || result.text;
      const exact = matches.find(seg => seg.startMs === rawAtMs);
      const byExcerpt = excerpt ? matches.find(seg => seg.text.includes(excerpt)) : undefined;
      const closest = matches.reduce((best, seg) =>
        Math.abs(seg.startMs - rawAtMs) < Math.abs(best.startMs - rawAtMs) ? seg : best, matches[0]);
      // Whole-second timestamps come from [MM:SS] display prefixes, so prefer excerpt match first.
      const segment = rawAtMs % 1000 === 0 ? (byExcerpt ?? exact ?? closest) : (exact ?? byExcerpt ?? closest);
      result.atMs = segment.startMs;
    }
    return result;
  }
  const rawActions = llmResult.actionItems ?? llmResult.todos;
  const normalizedResult = {
    ...llmResult,
    brief: normalize(cleanShortLine(llmResult.brief, 300)),
    decisions: Array.isArray(llmResult.decisions) ? llmResult.decisions.map(normalizeTimedItem) : [],
    actionItems: Array.isArray(rawActions) ? rawActions.map(normalizeTimedItem) : [],
    outline: llmResult.outline && typeof llmResult.outline === 'object' ? {
      ...llmResult.outline,
      topic: normalize(llmResult.outline.topic),
      branches: Array.isArray(llmResult.outline.branches) ? llmResult.outline.branches.map(branch => ({
        ...branch,
        title: normalize(branch?.title),
        items: Array.isArray(branch?.items) ? branch.items.map(normalizeTimedItem) : [],
      })) : [],
    } : llmResult.outline,
  };
  const minutes = cleanMeetingMinutes(normalizedResult, { durationMs: maxTsMs });
  const outline = cleanMeetingOutline(normalizedResult.outline, { elapsedMs: maxTsMs });
  const decisions = minutes.decisions;
  const keyPoints = cleanStringList(normalizeList(llmResult.keyPoints), 14, 240);
  const actionItems = minutes.todos;

  let chapters = draft.chapters;
  if (Array.isArray(llmResult.chapters) && llmResult.chapters.length > 0) {
    const parsedChapters = [];
    for (const ch of llmResult.chapters) {
      if (!ch || typeof ch !== 'object') continue;
      const chTitle = normalize(cleanShortLine(ch.title, 40));
      const chSummary = normalize(cleanShortLine(ch.summary, 240));
      if (!chTitle) continue;
      const rawStart = Number(ch.startMs);
      const rawEnd = Number(ch.endMs ?? rawStart);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
      const startMs = Math.min(maxTsMs, Math.max(0, Math.round(rawStart)));
      const endMs = Math.min(maxTsMs, Math.max(startMs, Math.round(rawEnd)));
      parsedChapters.push({ title: chTitle, summary: chSummary, startMs, endMs });
      if (parsedChapters.length >= 12) break;
    }
    if (parsedChapters.length > 0) {
      parsedChapters.sort((a, b) => a.startMs - b.startMs);
      chapters = parsedChapters;
    }
  }

  if (keyPoints.length === 0 && decisions.length === 0 && actionItems.length === 0 && !cleanShortLine(llmResult.brief, 300)) {
    return draft;
  }

  const { dateTime } = formatShanghaiParts(createdAt);
  const mdParts = [
    `# ${resolvedTitle}`,
    '',
    `- 记录时间：${dateTime}（北京时间）`,
    `- 录音时长：${formatDurationChinese(durationMs)}`,
    '',
    '## 核心摘要',
    brief,
  ];

  if (decisions.length > 0) {
    mdParts.push('', '## 关键结论');
    for (const d of decisions) mdParts.push(`- ${d.text}`);
  }

  mdParts.push('', '## 讨论要点');
  if (keyPoints.length > 0) {
    for (const p of keyPoints) mdParts.push(`- ${p}`);
  } else {
    mdParts.push(`- ${brief}`);
  }

  mdParts.push('', '## 待办与跟进');
  if (actionItems.length > 0) {
    for (const item of actionItems) {
      mdParts.push(`- [ ] ${meetingTodoLabel(item)}`);
    }
  } else {
    mdParts.push('- 本次未提及明确待办。');
  }

  let summaryMd = mdParts.join('\n');
  if (summaryMd.length > MAX_SUMMARY_CHARS) {
    summaryMd = `${summaryMd.slice(0, MAX_SUMMARY_CHARS - 24).trimEnd()}\n…（纪要内容已截断）`;
  }

  return {
    ...draft,
    title: resolvedTitle,
    brief,
    summaryMd,
    chapters,
    minutes,
    outline,
    summarySource: 'llm',
  };
}

function sampleMeetingTranscript(transcript) {
  if (transcript.length <= MAX_LLM_TRANSCRIPT_CHARS) return transcript;
  // 首尾和三个中段等距取样，省略标记也计入长度，避免将不相邻的发言拼成一句。
  const count = 5;
  const gap = '\n…（部分转写已省略）\n';
  const width = Math.floor((MAX_LLM_TRANSCRIPT_CHARS - gap.length * (count - 1)) / count);
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((transcript.length - width) * i / (count - 1));
    const end = start + width;
    const chunk = transcript.slice(start, end);
    // 尽量保留完整时间戳行。单行超长时仍保留各段内容，不拆开代理对。
    const left = start && transcript[start - 1] !== '\n' ? chunk.indexOf('\n') + 1 : 0;
    const right = end < transcript.length && transcript[end] !== '\n' ? chunk.lastIndexOf('\n') : width;
    const sample = right > left ? chunk.slice(left, right) : chunk;
    samples.push(sample.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, ''));
  }
  return samples.join(gap);
}

export async function summarizeMeetingWithLlm({
  transcript,
  durationMs,
  title,
  marks = [],
  template,
  llmConfig,
  timeoutMs = DEFAULT_LLM_SUMMARY_TIMEOUT_MS,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  if (!llmConfig?.baseUrl || !llmConfig?.model || typeof fetchImpl !== 'function') return null;
  // 先判断原文，避免长稿采样插入的省略提示被算作人声。
  if (countMeaningfulMeetingChars(transcript) < MIN_LLM_SUMMARY_SPEECH_CHARS) return null;
  const boundedTranscript = sampleMeetingTranscript(String(transcript).trim());

  const systemPrompt = [
    '你是飞书妙记风格的中文智能会议纪要助手。请严格根据给定带时间戳的语音转写内容，提炼清晰、精炼、结构化的会议纪要。',
    meetingFocus(template),
    '要求：',
    '1. 只输出严格合法的 JSON 对象，不要输出任何额外说明或前后缀。',
    '2. 忠实于原话，绝不编造未提及的事实、人名、日期或待办；去掉口水话和重复口误。',
    '3. 如果内容很短或只是随口记录，按真实内容简明总结；如果没有明确待办，actionItems 返回空数组 []，绝不填“核对以上要点”之类的空话。',
    '4. JSON 字段格式：',
    '{',
    '  "title": "精准简短的中文主题（6到22字，不要带日期编号）",',
    '  "brief": "1到2句核心摘要（不超过120字）",',
    '  "decisions": [{"text": "明确拍板的结论", "atMs": 0, "quote": "不超过60字的原话摘录"}],',
    '  "keyPoints": ["按逻辑归纳的关键讨论要点，每条精炼"],',
    '  "actionItems": [{"text": "具体待办", "atMs": 0, "owner": "会上明确说的负责人，否则空字符串", "due": "会上明确说的期限，否则空字符串"}],',
    '  "chapters": [{"title": "章节主题（不超过18字）", "summary": "本段核心内容（不超过100字）", "startMs": 0, "endMs": 60000}],',
    '  "outline": {"topic": "会议主题", "branches": [{"title": "不超过12字的分支名", "items": [{"text": "不超过40字的要点", "atMs": 0}]}]}',
    '}',
    '5. decisions、actionItems 和 outline 的 atMs 必须由转写行首真实时间戳换算为毫秒。quote 必须摘自原话。owner、due 没明确说就填空字符串，绝不猜。',
    '6. 没有明确结论时 decisions 返回空数组。outline 最多6个分支，每支最多8条。',
    '另外，若转写行带有发言人标识（如“说话人 A：”或具体姓名），提炼决议与待办负责人（owner）时必须忠实沿用该发言人标识，不要编造未出现的姓名。',
  ].join('\n');

  const userPrompt = [
    `录音时长：${formatDurationChinese(durationMs)}（共 ${Math.max(0, Math.round(durationMs || 0))} 毫秒）`,
    title && !isDefaultAutoTitle(title) ? `用户指定标题：${cleanShortLine(title, 60)}` : '',
    marks.length > 0 ? `用户认为重要的标记和笔记：\n${formatMarksForPrompt(marks)}` : '',
    '带时间戳的逐字转写（[MM:SS] 或 [HH:MM:SS] 对应毫秒位置）：',
    boundedTranscript,
  ].filter(Boolean).join('\n\n');

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const combinedSignal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0];

  const headers = { 'Content-Type': 'application/json' };
  if (llmConfig.apiKey) headers.Authorization = `Bearer ${llmConfig.apiKey}`;

  const resp = await fetchImpl(`${llmConfig.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    signal: combinedSignal,
    body: JSON.stringify({
      model: llmConfig.model,
      temperature: 0.2,
      max_tokens: 3072,
      ...fastModelParameters(),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!resp.ok) {
    throw new Error(`HTTP_${resp.status}`);
  }
  const body = await resp.json();
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) return null;
  return JSON.parse(stripJsonFence(content));
}

function liveTranscriptWindow(transcript) {
  if (transcript.length <= MAX_LLM_TRANSCRIPT_CHARS) return transcript;
  const start = transcript.length - MAX_LLM_TRANSCRIPT_CHARS;
  const newline = transcript.indexOf('\n', start - 1);
  return transcript.slice(newline < 0 ? start : newline + 1);
}

export function mapMeetingTranscriptChunks(transcript) {
  const lines = [];
  const re = /^\s*\[?(\d{1,3}):([0-5]\d)(?::([0-5]\d))?(?:\.(\d{1,3}))?\]?\s+(.+)$/;
  for (const line of String(transcript ?? '').split(/\r?\n/)) {
    const match = re.exec(line);
    if (!match) continue;
    const [first, second, third] = match.slice(1).map(Number);
    const seconds = match[3] === undefined ? first * 60 + second : first * 3600 + second * 60 + third;
    lines.push({ atMs: seconds * 1000 + Number((match[4] ?? '').padEnd(3, '0')), text: line.trim() });
  }
  const chunks = [];
  let current;
  for (const line of lines) {
    if (!current) {
      current = { index: chunks.length, startMs: line.atMs, endMs: line.atMs, lines: [line.text] };
      continue;
    }
    current.lines.push(line.text);
    current.endMs = line.atMs;
    const target = current.index === 0 ? 38_000 : 60_000;
    const sentenceEnd = /[。！？!?；;]["'”’）)]?$/.test(line.text);
    if (current.endMs - current.startMs >= target && sentenceEnd) {
      chunks.push(current);
      current = undefined;
    }
  }
  if (current) chunks.push(current);
  return chunks.map(chunk => ({
    ...chunk,
    text: chunk.lines.join('\n'),
    hash: createHash('sha256').update(chunk.lines.join('\n')).digest('hex'),
  }));
}

export async function mapMeetingOutlineChunk({ chunk, template, llmConfig, timeoutMs = 12_000, signal, fetchImpl }) {
  const raw = await requestMeetingFastModel({
    llmConfig, timeoutMs, signal, fetchImpl, maxTokens: 700, temperature: 0.1,
    systemPrompt: [
      '你是会议转写 Map 压缩器。仅依据这一块转写提炼3到5条要点、决定、待办和时间锚。',
      meetingFocus(template),
      '过滤测试、灵动岛、嗯啊、重复口头语和无信息寒暄。绝不补充原话没有的事实。',
      '只输出JSON：{"items":[{"text":"不超过100字","atMs":0}]}。atMs取对应原句时间戳。',
    ].join('\n'),
    userPrompt: chunk.text,
  });
  if (!raw) return { hash: chunk.hash, text: chunk.text };
  try {
    const match = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const parsed = JSON.parse(match ? match[1] : raw);
    const items = Array.isArray(parsed) ? parsed : parsed.items;
    if (!Array.isArray(items)) throw new Error('items');
    const text = items.slice(0, 5).map(item => {
      const body = cleanShortLine(item?.text, 100);
      const atMs = boundedModelTime(item?.atMs, MAX_DURATION_MS);
      return body ? `[${formatTimestamp(atMs / 1000)}] ${body}` : '';
    }).filter(Boolean).join('\n');
    return { hash: chunk.hash, text: text || chunk.text };
  } catch { return { hash: chunk.hash, text: chunk.text }; }
}

function stableBranchId(title, used = new Set()) {
  const stem = createHash('sha256').update(String(title)).digest('hex').slice(0, 12);
  let id = `branch-${stem}`;
  for (let n = 2; used.has(id); n += 1) id = `branch-${stem}-${n}`;
  used.add(id);
  return id;
}

function withStableBranchIds(raw, previous) {
  const used = new Set();
  const branches = (Array.isArray(raw?.branches) ? raw.branches : []).map((branch, index) => {
    const prior = previous?.branches?.find(item => item.id && item.id === branch?.id) ??
      previous?.branches?.find(item => item.id && item.title === branch?.title && !used.has(item.id));
    const candidate = typeof branch?.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(branch.id)
      ? branch.id : prior?.id;
    const id = candidate && !used.has(candidate) ? candidate : stableBranchId(branch?.title ?? index, used);
    used.add(id);
    return { ...branch, id };
  });
  return { ...raw, branches };
}

export async function outlineMeetingWithLlm({
  transcript,
  elapsedMs,
  title,
  marks = [],
  template,
  previous,
  llmConfig,
  timeoutMs = DEFAULT_LLM_SUMMARY_TIMEOUT_MS,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  if (!llmConfig?.baseUrl || !llmConfig?.model || typeof fetchImpl !== 'function') return null;
  const boundedTranscript = liveTranscriptWindow(String(transcript ?? '').trim());
  if (!boundedTranscript) return null;
  const systemPrompt = [
    '你是实时会议大纲整理助手。只根据转写和用户标记整理，不补充转写中没有的事实。',
    meetingFocus(template),
    '只输出严格合法的 JSON，不要 Markdown、解释或额外字段。格式：',
    '{"topic":"会议主题","branches":[{"id":"稳定分支ID","title":"不超过12字","items":[{"text":"不超过40字","atMs":0}]}]}',
    '最多6个分支，每支最多8条；空分支不要输出。上一版分支的 id 必须逐字保留，新增分支使用 branch- 开头的短稳定ID。',
    '新要点的 atMs 必须由转写行首 [MM:SS] 或 [HH:MM:SS] 换算为毫秒，且不超过录音已进行毫秒数。',
    '转写可能只包含最近一段。保留上一版大纲中的早期要点及原 atMs。',
    '上一版大纲已有分支名尽量原样沿用，只追加或根据原话修订，保持分支和顺序稳定。',
    '若转写行带有发言人标识（如“说话人 A：”或具体姓名），整理要点时忠实沿用该发言人标识，不要编造未出现的姓名。',
  ].join('\n');
  const userPrompt = [
    `录音已进行：${Math.max(0, Math.round(elapsedMs || 0))} 毫秒`,
    title ? `会议标题：${cleanShortLine(title, MAX_TITLE_CHARS)}` : '',
    marks.length > 0 ? `用户认为重要的标记和笔记：\n${formatMarksForPrompt(marks)}` : '',
    previous ? `上一版大纲：\n${JSON.stringify(previous)}` : '',
    `带真实时间戳的转写：\n${boundedTranscript}`,
  ].filter(Boolean).join('\n\n');
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const combinedSignal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0];
  const headers = { 'Content-Type': 'application/json' };
  if (llmConfig.apiKey) headers.Authorization = `Bearer ${llmConfig.apiKey}`;
  const resp = await fetchImpl(`${llmConfig.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    signal: combinedSignal,
    body: JSON.stringify({
      model: llmConfig.model,
      temperature: 0.1,
      max_tokens: 2048,
      ...fastModelParameters(),
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    }),
  });
  if (!resp.ok) throw new Error(`HTTP_${resp.status}`);
  const body = await resp.json();
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) return null;
  return JSON.parse(stripJsonFence(content));
}

export async function runMlxWhisper({ audioPath, outDir, language, whisperBin, whisperModel, timeoutMs, signal }) {
  const bin = whisperBin || process.env.VIVIC_MLX_WHISPER_BIN || DEFAULT_WHISPER_BIN;
  if (!existsSync(bin)) {
    throw new HomeError('TRANSCRIBE_UNAVAILABLE', '本机语音转写引擎未就绪，请先检查电脑端语音转写配置');
  }
  const model = whisperModel || process.env.VIVIC_MLX_WHISPER_MODEL || DEFAULT_WHISPER_MODEL;
  const args = [
    audioPath,
    '--model', model,
    '--condition-on-previous-text', 'False',
    '--no-speech-threshold', '0.6',
    '--output-format', 'json',
    '--output-dir', outDir,
  ];
  if (language && language !== 'auto') {
    args.push('--language', language);
  }
  if (!language || language === 'zh') {
    args.push('--initial-prompt', ZH_WHISPER_INITIAL_PROMPT);
  }
  await new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(new HomeError('UNAVAILABLE', '转写服务已停止'));
      return;
    }
    const child = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
      env: whisperEnv(bin),
    });
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killEscalation;

    const terminate = () => {
      killProcessGroup(child, 'SIGTERM');
      killEscalation = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 3000);
      killEscalation.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS);
    timer.unref();

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killEscalation);
      signal?.removeEventListener('abort', onAbort);
    };

    child.stderr?.resume();
    child.once('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectRun(new HomeError('TRANSCRIBE_FAILED', '录音转写进程启动失败，请稍后重试'));
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        rejectRun(new HomeError('UNAVAILABLE', '转写服务已停止'));
      } else if (timedOut) {
        rejectRun(new HomeError('TRANSCRIBE_TIMEOUT', '录音转写超时，请稍后重试或分段录制'));
      } else if (code !== 0) {
        rejectRun(new HomeError('TRANSCRIBE_FAILED', '录音转写未能完成，请检查录音文件后重试'));
      } else {
        resolveRun();
      }
    });
  });

  const stem = basename(audioPath).replace(/\.[^.]+$/, '');
  const jsonPath = assertContainedPath(outDir, join(outDir, `${stem}.json`));
  if (!existsSync(jsonPath)) {
    throw new HomeError('TRANSCRIBE_FAILED', '未生成转写结果，请稍后重试');
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(jsonPath, 'utf8'));
  } catch {
    throw new HomeError('TRANSCRIBE_FAILED', '转写结果解析失败，请稍后重试');
  }
  return {
    text: typeof parsed?.text === 'string' ? parsed.text : '',
    segments: Array.isArray(parsed?.segments) ? parsed.segments : [],
  };
}

export class MeetingService {
  uploads = new Map();
  streamTransition = Promise.resolve();
  finishedStreams = new Map();
  activeTranscribes = 0;
  closingController = new AbortController();

  constructor({
    store,
    uploadsDir,
    stateDir,
    workspaceDir,
    whisperBin,
    whisperModel,
    transcriber = runMlxWhisper,
    liveTranscriber,
    asrKey = meetingAsrKey,
    macAudioClient = new MacAudioClient(),
    WebSocket,
    localAsrUrl,
    meetingAsrMode = 'local-first',
    captionReviser,
    fastLlmConfig,
    transcribeTimeoutMs = DEFAULT_TRANSCRIBE_TIMEOUT_MS,
    summarizer,
    outliner = outlineMeetingWithLlm,
    outlineMapper,
    llmConfig,
    summaryTimeoutMs = DEFAULT_LLM_SUMMARY_TIMEOUT_MS,
    now = Date.now,
    logger,
  }) {
    this.store = store;
    const baseUploadsDir = uploadsDir ?? (stateDir ? join(resolve(stateDir), 'meeting-uploads') : undefined);
    if (!baseUploadsDir) throw new Error('MeetingService requires uploadsDir or stateDir');
    this.uploadsDir = resolve(baseUploadsDir);
    const resolvedWorkspace = expandHome(workspaceDir) ?? join(dirname(this.uploadsDir), 'workspace');
    this.meetingsMemoryDir = resolve(resolvedWorkspace, 'meetings');
    this.whisperBin = whisperBin;
    this.whisperModel = whisperModel;
    this.transcriber = transcriber;
    this.liveTranscriber = liveTranscriber;
    this.asrKey = asrKey;
    this.macAudioClient = macAudioClient;
    this.WebSocket = WebSocket;
    this.localAsrUrl = localAsrUrl;
    this.meetingAsrMode = meetingAsrMode;
    this.captionReviser = captionReviser;
    this.fastLlmConfig = fastLlmConfig;
    this.captionRevisions = new Set();
    this.outlineCache = new Map();
    this.outlineQueue = new Map();
    this.livePool = undefined;
    this.livePending = 0;
    this.liveQueue = Promise.resolve();
    this.liveResults = new Map();
    this.liveDirectories = new Map();
    this.transcribeTimeoutMs = transcribeTimeoutMs;
    this.liveTranscribeTimeoutMs = Math.min(transcribeTimeoutMs, LIVE_SEGMENT_TIMEOUT_MS);
    this.llmConfig = llmConfig;
    this.summaryTimeoutMs = summaryTimeoutMs;
    this.summarizer = summarizer ?? (llmConfig ? summarizeMeetingWithLlm : undefined);
    this.outliner = outliner ?? outlineMeetingWithLlm;
    this.outlineMapper = outlineMapper;
    this.now = now;
    this.logger = logger;

    if (existsSync(this.uploadsDir)) {
      this.clearOrphanUploads();
    }
    if (existsSync(this.meetingsMemoryDir)) {
      this.clearOrphanMemoryTempFiles();
    }
    this.sweepTimer = setInterval(() => this.pruneExpiredUploads(), UPLOAD_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  // Serialize start/control/stop. Never queue audio behind another meeting's finish.
  transition(task) {
    const result = this.streamTransition.then(() => {
      if (this.closingController.signal.aborted) unavailable();
      return task();
    });
    this.streamTransition = result.catch(() => {});
    return result;
  }

  armStreamIdle(session) {
    clearTimeout(session.timer);
    if (session.finishing) return;
    // The Mac keeps producing samples even after the phone locks/backgrounds.
    // Phone requests renew the generous 2h safety lease; explicit stop ends immediately.
    session.timer = session.source === 'computer'
      ? setTimeout(() => this.autoStop(session, '手机长时间未连接，录音已自动收尾', { normal: true }), COMPUTER_IDLE_MS).unref()
      : setTimeout(() => session.asr.close(), STREAM_IDLE_MS).unref();
  }

  bindCapture(session, capture, signal) {
    session.capture = capture;
    session.unbind?.();
    const disconnected = () => {
      // Do NOT stop computer recording when phone locks or drops WS; detach callback only.
      if (this.stream === session && session.capture === capture) session.capture = undefined;
    };
    signal?.addEventListener('abort', disconnected, { once: true });
    session.unbind = () => signal?.removeEventListener('abort', disconnected);
    if (signal?.aborted) disconnected();
  }

  captureEvent(session, data) {
    if (this.stream !== session) return;
    try { session.capture?.({ ...data, meetingId: session.meetingId }); }
    catch { this.logger?.warn?.('本次会议收音状态投递失败'); }
  }

  autoStop(session, message, { normal = false } = {}) {
    if (this.stream !== session || (!normal && session.failed)) return;
    if (!normal) session.failed = true;
    if (message) this.captureEvent(session, { event: normal ? 'warning' : 'error', message });
    if (session.finishing) return;
    this.transition(() => {
      if (this.stream === session) return this.finishStream(session);
    }).catch(() => this.logger?.warn?.('电脑录音自动收尾失败'));
  }

  bindAsrSession(session, asr, offsetRef, remapKeys) {
    const keys = remapKeys ? new Map() : undefined;
    asr.on('utterance', utterance => {
      if (this.stream !== session || session.asr !== asr) return;
      const offset = typeof offsetRef === 'function' ? offsetRef() : offsetRef;
      if (keys) {
        if (!keys.has(utterance.key)) keys.set(utterance.key, String(session.nextKey++));
        utterance = { ...utterance, key: keys.get(utterance.key),
          startMs: offset + utterance.startMs, endMs: offset + utterance.endMs };
      }
      const text = filterLiveCaptionText(utterance.text);
      if (!text) return;
      utterance = { ...utterance, text };
      if (utterance.definite) {
        session.segments.set(utterance.key, utterance);
        session.lastEndMs = Math.max(session.lastEndMs, utterance.endMs);
        const key = Number(utterance.key);
        session.nextKey = Math.max(session.nextKey, session.segments.size, Number.isSafeInteger(key) ? key + 1 : 0);
      }
      this.deliverCaption(session, utterance);
      if (utterance.definite) this.scheduleCaptionRevision(session, utterance);
    });
    asr.once('close', () => {
      if (session.asr !== asr) return;
      if (session.source === 'computer') {
        clearTimeout(session.asrStableTimer);
        session.asrStableTimer = undefined;
        if (session.tap && !session.tapEnded && !session.finishing) {
          this.recoverComputerAsr(session);
        }
        return;
      }
      clearTimeout(session.timer);
      session.caption = undefined;
      session.expiry = setTimeout(() => {
        if (this.stream === session) this.stream = undefined;
      }, session.segments.size ? MAX_DURATION_MS : LIVE_CACHE_TTL_MS).unref();
    });
  }

  recoverComputerAsr(session) {
    if (this.stream !== session || session.finishing || session.tapEnded || session.asrReconnecting) return;
    session.asrDegraded = true;
    session.asrReconnecting = true;
    clearTimeout(session.asrStableTimer);
    session.asrStableTimer = undefined;
    session.asrReconnectAttempts = (session.asrReconnectAttempts ?? 0) + 1;
    this.captureEvent(session, { event: 'asr_reconnecting', message: '识别通道重连中，电脑录音仍在继续' });
    const delay = session.asrReconnectAttempts === 1
      ? 200
      : Math.min(COMPUTER_ASR_RECONNECT_MAX_MS, COMPUTER_ASR_RECONNECT_BASE_MS * (2 ** Math.min(session.asrReconnectAttempts - 2, 5)));
    session.asrReconnectTimer = setTimeout(async () => {
      session.asrReconnectTimer = undefined;
      if (this.stream !== session || session.finishing || session.tapEnded || this.closingController.signal.aborted) {
        session.asrReconnecting = false;
        return;
      }
      const mode = this.streamAsrMode();
      const providers = mode === 'local-only' ? ['local']
        : mode === 'bailian-only' ? ['bailian']
          : mode === 'bailian-first' ? ['bailian', 'local'] : ['local', 'bailian'];
      for (const provider of providers) {
        if (provider === 'bailian' && !this.asrKey()) continue;
        let nextAsr;
        try { nextAsr = this.createStreamAsr(provider, true); } catch { continue; }
        let streamingOffset = Math.max(session.audioMs ?? 0, session.lastEndMs ?? 0);
        session.asr = nextAsr;
        session.provider = provider === 'local' ? 'local-sensevoice' : 'bailian';
        this.bindAsrSession(session, nextAsr, () => streamingOffset, true);
        try {
          const started = await nextAsr.start();
          if (started === false || nextAsr.isClosed) { nextAsr.close(); continue; }
        } catch {
          nextAsr.close();
          continue;
        }
        if (this.stream !== session || session.finishing || session.tapEnded) {
          nextAsr.close();
          session.asrReconnecting = false;
          return;
        }
        streamingOffset = Math.max(session.audioMs ?? 0, session.lastEndMs ?? 0);
        session.asrReconnecting = false;
        session.asrDegraded = false;
        session.asrStableTimer = setTimeout(() => {
          if (this.stream === session && !session.asrDegraded) session.asrReconnectAttempts = 0;
        }, COMPUTER_ASR_STABLE_RESET_MS);
        session.asrStableTimer.unref?.();
        this.captureEvent(session, { event: 'asr_reconnected', message: '实时字幕已恢复' });
        return;
      }
      session.asrReconnecting = false;
      this.recoverComputerAsr(session);
    }, delay);
    session.asrReconnectTimer.unref?.();
  }

  persistComputerDraft(session, result) {
    if (session.source !== 'computer' || !this.store) return;
    if (!result.segments.length && !(result.durationMs > 0)) return;
    try {
      if (this.store.getMeeting(session.meetingId)) return;
      const createdAt = session.startedAt ?? this.now();
      const rawSegs = result.segments.map(s => ({
        start: (s.startMs ?? 0) / 1000,
        end: (s.endMs ?? s.startMs ?? 0) / 1000,
        text: s.text,
        ...(s.speakerId ? { speakerId: s.speakerId } : {}),
        ...(s.speakerLabel ? { speakerLabel: s.speakerLabel } : {}),
      }));
      const draft = buildMeetingDraft({ durationMs: result.durationMs ?? 0, createdAt, segments: rawSegs });
      this.store.saveMeeting({
        id: session.meetingId,
        title: draft.title,
        summaryMd: draft.summaryMd,
        transcript: draft.transcript,
        durationMs: result.durationMs ?? 0,
        createdAt,
        updatedAt: this.now(),
        brief: draft.brief,
        segments: draft.segments,
        chapters: draft.chapters,
        template: session.template,
      });
    } catch {
      this.logger?.warn?.('电脑录音草稿自动落库失败');
    }
  }

  async startCapture(session, p) {
    const { meetingId } = session;
    const ensureRecording = () => session.recording ??= new MeetingRecording(this.uploadsDir, meetingId);
    let ready;
    try {
      if (existsSync(join(this.uploadsDir, RECORDINGS_DIR, meetingId + '.wav'))) {
        throw new HomeError('UNAVAILABLE', '该会议已有电脑录音，请使用新的会议编号');
      }
      session.tap = await this.macAudioClient.start({
        meetingId, includeMic: p.includeMic ?? false, excludePids: p.excludePids ?? [],
        signal: this.closingController.signal,
        onEvent: data => {
          if (this.stream !== session || session.tapEnded) return;
          // A single socket read can contain the acknowledgement and the
          // first resumed samples. Switch state before processing that PCM.
          if (data.event === 'paused') session.paused = true;
          if (data.event === 'resumed') session.paused = false;
          if (data.event === 'ready') { ready = data; return; }
          if (data.event === 'stopped') {
            session.tapEnded = true;
            if (!session.finishing) this.autoStop(session, '电脑录音意外结束');
            return;
          }
          this.captureEvent(session, data);
          if (data.event === 'permission' || data.event === 'error') {
            session.tapEnded = true;
            this.autoStop(session);
          }
        },
        onPcm: pcm => {
          if (this.stream !== session || session.paused || session.tapEnded || session.failed) return;
          if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > MAX_PCM_BYTES) {
            return this.autoStop(session, '电脑录音数据无效');
          }
          try {
            ensureRecording().append(pcm);
            session.audioMs += pcm.length / 32;
          } catch { return this.autoStop(session, '电脑录音写入失败，请检查剩余空间'); }
          if (session.asr && session.asr.state === 'streaming' && !session.asr.ended && !session.asr.isClosed) {
            try { session.asr.push(pcm); }
            catch {
              session.degradedMs = (session.degradedMs ?? 0) + pcm.length / 32;
              session.asr.close();
              this.recoverComputerAsr(session);
            }
          } else {
            session.degradedMs = (session.degradedMs ?? 0) + pcm.length / 32;
          }
        },
      });
      if (this.stream !== session || session.failed) unavailable();
      ensureRecording();
      this.captureEvent(session, ready ?? { event: 'ready' });
      session.limit = setTimeout(() => this.autoStop(session, '已达到最长录音时间', { normal: true }), MAX_DURATION_MS).unref();
    } catch (err) {
      session.finishing = true;
      if (!session.failed) this.captureEvent(session, { event: 'error',
        message: err instanceof HomeError ? err.message : '无法启动电脑收音' });
      session.tap?.close?.();
      this.closeRecording(session);
      session.asr.close();
      clearTimeout(session.expiry);
      session.unbind?.();
      if (this.stream === session) this.stream = undefined;
      throw err;
    }
  }

  closeRecording(session) {
    try { session.recording?.close(); }
    catch {
      session.failed = true;
      this.captureEvent(session, { event: 'error', message: '电脑录音文件收尾失败' });
    }
  }

  streamReply(session, { reattached = false } = {}) {
    const { meetingId, provider, source, template } = session;
    return {
      ok: true, mode: 'stream', meetingId, provider,
      ...(session.extended && { source, template }),
      ...(reattached && source === 'computer' && {
        paused: Boolean(session.paused),
        segments: [...session.segments.values()],
      }),
    };
  }

  streamAsrMode() {
    const mode = this.meetingAsrMode ?? 'local-first';
    if (!['local-first', 'bailian-first', 'local-only', 'bailian-only'].includes(mode)) {
      throw new HomeError('INVALID_REQUEST', '会议识别通道配置无效');
    }
    return mode;
  }

  captionRevisionConfig() {
    return this.fastLlmConfig ?? this.llmConfig;
  }

  createStreamAsr(provider, resume) {
    if (provider === 'bailian') return new BailianMeetingAsr({ apiKey: this.asrKey(), WebSocket: this.WebSocket });
    return new LocalMeetingAsr({ url: this.localAsrUrl, WebSocket: this.WebSocket });
  }

  scheduleCaptionRevision(session, utterance) {
    if ([...utterance.text].length < 6 || !this.captionRevisionConfig() && !this.captionReviser) return;
    if (this.closingController.signal.aborted) return;
    const key = utterance.key;
    const original = utterance.text;
    const context = [...session.segments.values()].slice(-3, -1).map(item => item.text);
    const revision = (async () => {
      const revised = this.captionReviser
        ? await this.captionReviser({ text: original, context, llmConfig: this.captionRevisionConfig(),
          timeoutMs: 2500, signal: this.closingController.signal })
        : await reviseMeetingUtterance({ text: original, context, llmConfig: this.captionRevisionConfig(),
          timeoutMs: 2500, signal: this.closingController.signal });
      const current = session.segments.get(key);
      if (this.stream !== session || current?.text !== original || !current.definite ||
          typeof revised !== 'string' || !revised.trim() || revised.trim() === original) return;
      const next = { ...current, text: revised.trim() };
      session.segments.set(key, next);
      this.deliverCaption(session, next, true);
    })().catch(() => {}).finally(() => this.captionRevisions.delete(revision));
    this.captionRevisions.add(revision);
  }

  deliverCaption(session, utterance, revised = false) {
    if (this.stream !== session) return;
    try { session.caption?.({ meetingId: session.meetingId, provider: session.provider, ...utterance, revised }); }
    catch { this.logger?.warn('本次会议字幕投递失败'); }
  }

  liveStart(p, caption, capture, signal, options = {}) {
    fields(p, ['meetingId', 'source', 'template', 'includeMic', 'excludePids', 'reattachOnly']);
    const meetingId = validateSafeId(p.meetingId, '会议编号无效');
    const source = p.source === undefined ? 'phone' : p.source;
    const ownerDeviceId = typeof options.ownerDeviceId === 'string' && options.ownerDeviceId
      ? options.ownerDeviceId.toLowerCase() : undefined;
    if (!['phone', 'computer'].includes(source) ||
        p.includeMic !== undefined && typeof p.includeMic !== 'boolean' ||
        p.reattachOnly !== undefined && typeof p.reattachOnly !== 'boolean' ||
        p.excludePids !== undefined && (!Array.isArray(p.excludePids) || p.excludePids.length > 128 ||
          p.excludePids.some(pid => !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff))) invalid();
    const extended = p.source !== undefined || p.template !== undefined;
    const template = normalizeMeetingTemplate(p.template);
    if (source === 'computer' && typeof caption !== 'function') unavailable();
    const fallback = {
      ok: false, mode: 'segment', meetingId, provider: 'segment-fallback',
      fallbackReason: '本地实时识别未启动且未配置云端密钥，当前为分段转写',
    };
    if (typeof caption !== 'function') {
      if (this.stream?.meetingId === meetingId && this.stream.source === 'phone') this.stream.asr.close();
      return fallback;
    }
    return this.transition(async () => {
      const previous = this.stream;
      if (previous?.meetingId === meetingId && previous.source !== source) invalid();
      const prevAlive = previous && !previous.finishing && (
        previous.source === 'computer' ? Boolean(previous.tap && !previous.tapEnded) : !previous.asr.isClosed
      );
      if (prevAlive && previous.meetingId === meetingId) {
        if (previous.ownerDeviceId && ownerDeviceId && previous.ownerDeviceId !== ownerDeviceId) {
          throw new HomeError('BUSY', '另一台设备正在控制这场会议录音');
        }
        if (previous.failed) unavailable();
        previous.caption = caption;
        if (p.template !== undefined) previous.template = template;
        previous.extended ||= extended;
        this.armStreamIdle(previous);
        if (source === 'computer') this.bindCapture(previous, capture, signal);
        return this.streamReply(previous, { reattached: source === 'computer' });
      }
      if (p.reattachOnly === true) {
        throw new HomeError('NOT_FOUND', '这场会议录音已结束');
      }
      if (prevAlive && previous.meetingId !== meetingId) {
        if (previous.ownerDeviceId && ownerDeviceId && previous.ownerDeviceId !== ownerDeviceId) {
          throw new HomeError(
            'BUSY',
            previous.source === 'computer'
              ? '另一台设备正在进行电脑会议录音，请先停止该录音'
              : '另一台设备正在进行实时会议转写，请先停止后再开始',
          );
        }
      }
      if (previous && (!previous.asr.isClosed || previous.tap)) await this.finishStream(previous);
      if (this.closingController.signal.aborted) unavailable();
      const mode = this.streamAsrMode();
      const providers = mode === 'local-only' ? ['local']
        : mode === 'bailian-only' ? ['bailian']
          : mode === 'bailian-first' ? ['bailian', 'local'] : ['local', 'bailian'];
      let lastFailure;
      for (const provider of providers) {
        if (provider === 'bailian' && !this.asrKey()) continue;
        clearTimeout(previous?.expiry);
        const resume = source === 'phone' && previous?.meetingId === meetingId ? previous : undefined;
        const offset = Math.max(resume?.audioMs ?? 0, resume?.lastEndMs ?? 0);
        let asr;
        try { asr = this.createStreamAsr(provider, resume); }
        catch (err) { lastFailure = err; continue; }
        const session = {
          source, extended: extended || resume?.extended, template: p.template === undefined && resume ? resume.template : template,
          meetingId, ownerDeviceId: ownerDeviceId ?? resume?.ownerDeviceId, asr, caption,
          provider: provider === 'local' ? 'local-sensevoice' : 'bailian', segments: resume?.segments ?? new Map(),
          audioMs: offset, lastEndMs: offset, nextKey: resume?.nextKey ?? 0, startedAt: this.now(),
        };
        this.stream = session;
        this.bindAsrSession(session, asr, offset, Boolean(resume));
        try {
          const started = await asr.start();
          if (started === false || asr.isClosed) throw new HomeError('UNAVAILABLE', '识别通道未就绪');
        } catch (err) {
          lastFailure = err;
          asr.close();
        }
        if (this.closingController.signal.aborted) unavailable();
        if (!asr.isClosed) {
          if (source === 'computer') {
            session.capture = capture;
            await this.startCapture(session, p);
          }
          this.finishedStreams.delete(meetingId);
          this.armStreamIdle(session);
          if (source === 'computer') this.bindCapture(session, capture, signal);
          return this.streamReply(session);
        }
        clearTimeout(session.expiry);
        if (this.stream === session) this.stream = resume ?? undefined;
      }
      if (previous && !previous.asr.isClosed) this.stream = previous;
      else if (!previous) this.stream = undefined;
      if (source === 'computer') {
        const message = '实时识别未就绪，无法开始电脑录音';
        try { capture?.({ meetingId, event: 'error', message }); } catch { /* phone disconnected */ }
        throw new HomeError('UNAVAILABLE', message);
      }
      return { ...fallback, ...(lastFailure?.code === 'INVALID_REQUEST' ? { fallbackReason: lastFailure.message } : {}) };
    });
  }

  liveAudio(p, options = {}) {
    fields(p, ['meetingId', 'pcmBase64']);
    const meetingId = validateSafeId(p.meetingId, '会议编号无效');
    const actorId = typeof options.deviceId === 'string' && options.deviceId ? options.deviceId.toLowerCase() : undefined;
    const encoded = p.pcmBase64;
    if (typeof encoded !== 'string' || !encoded.length || encoded.length > Math.ceil(MAX_PCM_BYTES / 3) * 4 ||
        encoded.length % 4 || !BASE64_RE.test(encoded)) invalid();
    const pcm = Buffer.from(encoded, 'base64');
    if (pcm.length > MAX_PCM_BYTES || pcm.length % 2 || pcm.toString('base64') !== encoded) invalid();
    const session = this.stream;
    if (session?.meetingId !== meetingId || session.source !== 'phone' || session.paused || session.asr.state !== 'streaming' || session.asr.ended) unavailable();
    if (session.ownerDeviceId && actorId && session.ownerDeviceId !== actorId) {
      throw new HomeError('BUSY', '只有发起该场录音的设备可以控制或推送音频');
    }
    session.asr.push(pcm);
    session.audioMs += pcm.length / 32;
    this.armStreamIdle(session);
    return { ok: true };
  }

  liveControl(p, options = {}) {
    fields(p, ['meetingId', 'action']);
    const meetingId = validateSafeId(p.meetingId, '会议编号无效');
    const actorId = typeof options.deviceId === 'string' && options.deviceId ? options.deviceId.toLowerCase() : undefined;
    if (!['pause', 'resume'].includes(p.action)) invalid();
    return this.transition(async () => {
      const session = this.stream;
      const alive = session?.meetingId === meetingId && !session.failed && (
        session.source === 'computer' ? Boolean(session.tap && !session.tapEnded) : !session.asr.isClosed
      );
      if (!alive) unavailable();
      if (session.ownerDeviceId && actorId && session.ownerDeviceId !== actorId) {
        throw new HomeError('BUSY', '只有发起该场录音的设备可以控制或推送音频');
      }
      const paused = p.action === 'pause';
      if (!!session.paused !== paused) {
        try {
          if (session.tap) await session.tap[p.action]();
          session.paused = paused;
          if (paused) session.recording?.flush();
        } catch (err) {
          this.autoStop(session, '无法控制电脑录音');
          throw err;
        }
      }
      this.armStreamIdle(session);
      return { ok: true, meetingId, paused };
    });
  }

  async finishStream(session) {
    const { meetingId, source, template } = session;
    session.finishing = true;
    clearTimeout(session.timer);
    clearTimeout(session.limit);
    clearTimeout(session.asrReconnectTimer);
    session.asrReconnectTimer = undefined;
    clearTimeout(session.asrStableTimer);
    session.asrStableTimer = undefined;
    session.unbind?.();
    if (session.tap) {
      // The stopped acknowledgement follows the last PCM frame. Drain it
      // before finalizing the file or asking recognition to emit its tail.
      try { if (!session.tapEnded) await session.tap.stop(); }
      catch {
        session.failed = true;
        this.captureEvent(session, { event: 'error', message: '电脑录音连接异常结束' });
      } finally {
        session.tapEnded = true;
        session.tap.close?.();
        this.closeRecording(session);
      }
    }
    let asrOk;
    if (session.asrReconnecting || session.asr?.state === 'waiting') {
      session.asr?.close();
      asrOk = false;
    } else if (session.asr && !session.asr.isClosed) {
      asrOk = await session.asr.finish();
    } else {
      asrOk = false;
    }
    const degradedMs = Math.round(session.degradedMs ?? 0);
    const ok = asrOk && !session.failed && degradedMs === 0;
    clearTimeout(session.expiry);
    const result = { ok, meetingId, segments: [...session.segments.values()],
      ...(session.extended && { durationMs: Math.round(session.audioMs), source, template }),
      ...(degradedMs > 0 && { degradedMs }) };
    this.persistComputerDraft(session, result);
    if (session.tap) this.captureEvent(session, { event: 'stopped', durationMs: result.durationMs, ok });
    if (this.stream === session) this.stream = undefined;
    if (!this.closingController.signal.aborted) {
      this.finishedStreams.set(meetingId, { result, at: this.now() });
      while (this.finishedStreams.size > 8) this.finishedStreams.delete(this.finishedStreams.keys().next().value);
    }
    return result;
  }

  liveStop(p, options = {}) {
    fields(p, ['meetingId']);
    const meetingId = validateSafeId(p.meetingId, '会议编号无效');
    const actorId = typeof options.deviceId === 'string' && options.deviceId
      ? options.deviceId.toLowerCase() : undefined;
    return this.transition(() => {
      if (this.stream?.meetingId === meetingId) {
        if (this.stream.ownerDeviceId && actorId && this.stream.ownerDeviceId !== actorId) {
          throw new HomeError('BUSY', '只有发起该场录音的设备或主设备可以停止录音');
        }
        return this.finishStream(this.stream);
      }
      const cached = this.finishedStreams.get(meetingId);
      if (!cached || this.now() - cached.at >= LIVE_CACHE_TTL_MS) unavailable();
      return cached.result;
    });
  }

  liveTranscribe(task) {
    if (this.liveTranscriber) {
      if (this.livePending >= MAX_LIVE_QUEUE) {
        throw new HomeError('BUSY', '实时转写排队较多，请稍后重试');
      }
      this.livePending += 1;
      const run = this.liveQueue.then(() => this.liveTranscriber(task));
      this.liveQueue = run.catch(() => {}).finally(() => { this.livePending -= 1; });
      return run;
    }
    this.livePool ??= new LiveWhisperPool({
      whisperBin: this.whisperBin,
      whisperModel: this.whisperModel,
      fallbackTranscriber: runMlxWhisper,
      timeoutMs: this.liveTranscribeTimeoutMs,
      logger: this.logger,
    });
    return this.livePool.transcribe(task);
  }

  pruneLiveResults() {
    const cutoff = this.now() - LIVE_CACHE_TTL_MS;
    for (const [key, entry] of this.liveResults) {
      if (entry.cachedAt <= cutoff) this.liveResults.delete(key);
    }
    while (this.liveResults.size > MAX_LIVE_CACHE) {
      this.liveResults.delete(this.liveResults.keys().next().value);
    }
  }

  async liveSegment(p) {
    fields(p, ['meetingId', 'seq', 'startMs', 'durationMs', 'dataBase64', 'language', 'prompt']);
    const meetingId = validateSafeId(p.meetingId, '会议编号无效');
    if (!Number.isSafeInteger(p.seq) || p.seq < 0 || !Number.isSafeInteger(p.startMs) || p.startMs < 0 ||
        p.startMs > MAX_DURATION_MS || !Number.isSafeInteger(p.durationMs) || p.durationMs < 500 || p.durationMs > 20_000 ||
        p.startMs + p.durationMs > MAX_DURATION_MS) {
      throw new HomeError('INVALID_REQUEST', '实时音频段序号、起点或时长无效');
    }
    if (typeof p.dataBase64 !== 'string' || p.dataBase64.length < 4 || p.dataBase64.length > MAX_LIVE_BASE64_LEN ||
        p.dataBase64.length % 4 !== 0 || !BASE64_RE.test(p.dataBase64)) {
      throw new HomeError('INVALID_REQUEST', '实时音频段编码或大小无效');
    }
    const raw = Buffer.from(p.dataBase64, 'base64');
    if (raw.length < 44 || raw.length > MAX_LIVE_RAW_BYTES) {
      throw new HomeError('INVALID_REQUEST', '实时音频段必须是带 WAV 头的有效音频');
    }
    if (!raw.subarray(0, 4).equals(Buffer.from('RIFF')) || !raw.subarray(8, 12).equals(Buffer.from('WAVE'))) {
      throw new HomeError('INVALID_REQUEST', '实时音频段必须是 WAV 格式');
    }
    let language = 'zh';
    if (p.language !== undefined && p.language !== null) {
      if (typeof p.language !== 'string' || !ALLOWED_LANGUAGES.has(p.language)) {
        throw new HomeError('INVALID_REQUEST', '不支持的转写语言设置');
      }
      language = p.language;
    }
    if (p.prompt !== undefined && (typeof p.prompt !== 'string' || p.prompt.length > 200)) {
      throw new HomeError('INVALID_REQUEST', '识别上下文长度无效');
    }
    this.pruneLiveResults();
    const cacheKey = `${meetingId}:${p.seq}`;
    const cached = this.liveResults.get(cacheKey);
    if (cached) return cached.promise;

    const liveDir = assertContainedPath(this.uploadsDir, join(this.uploadsDir, 'live', meetingId));
    const audioPath = assertContainedPath(liveDir, join(liveDir, `${p.seq}.wav`));
    // 从建目录前到删完本段都占用目录，避免另一段在 mkdir 和写文件之间移走空目录。
    const dir = this.liveDirectories.get(liveDir) ?? { users: 0 };
    this.liveDirectories.set(liveDir, dir);
    dir.users += 1;
    const promise = (async () => {
      try {
        if (dir.cleanup) await dir.cleanup;
        await mkdir(liveDir, { recursive: true, mode: 0o700 });
        await writeFile(audioPath, raw, { mode: 0o600 });
        const initialPrompt = !language || language === 'zh' || language === 'auto'
          ? `${ZH_WHISPER_INITIAL_PROMPT}${p.prompt ?? ''}` : (p.prompt ?? '');
        const rawResult = await this.liveTranscribe({
          path: audioPath,
          audioPath,
          language,
          prompt: initialPrompt,
          whisperBin: this.whisperBin,
          whisperModel: this.whisperModel,
          timeoutMs: this.liveTranscribeTimeoutMs,
          signal: this.closingController.signal,
        });
        const segmentEndMs = p.startMs + p.durationMs;
        const segments = filterWhisperSegments(rawResult?.segments, { language }).map(segment => {
          const startMs = Math.min(segmentEndMs, p.startMs + Math.max(0, Math.round(segment.start * 1000)));
          const endMs = Math.min(segmentEndMs, Math.max(startMs, p.startMs + Math.round(segment.end * 1000)));
          return { startMs, endMs, text: normalizeLiveChinesePunctuation(segment.text) };
        });
        return { ok: true, meetingId, seq: p.seq, speechDetected: segments.length > 0, segments };
      } catch (err) {
        if (err instanceof HomeError) throw err;
        throw new HomeError('TRANSCRIBE_FAILED', '实时音频段识别失败，请稍后重试');
      } finally {
        await rm(audioPath, { force: true }).catch(() => {});
        dir.users -= 1;
        if (dir.users === 0) {
          dir.cleanup = rmdir(liveDir).catch(err => {
            if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') {
              this.logger?.warn?.(`实时转写临时目录清理失败（${err.code}）`);
            }
          });
          await dir.cleanup;
          if (dir.users === 0) this.liveDirectories.delete(liveDir);
        }
      }
    })();
    this.liveResults.set(cacheKey, { cachedAt: this.now(), promise });
    while (this.liveResults.size > MAX_LIVE_CACHE) {
      this.liveResults.delete(this.liveResults.keys().next().value);
    }
    promise.catch(() => {
      if (this.liveResults.get(cacheKey)?.promise === promise) this.liveResults.delete(cacheKey);
    });
    return promise;
  }

  async incrementalLiveOutline(p, transcript, marks, previous) {
    const existing = this.outlineCache.get(p.meetingId);
    const prior = existing?.template === p.template ? existing : undefined;
    const chunks = mapMeetingTranscriptChunks(transcript);
    const cache = prior?.cache ?? new Map();
    const blockTranscript = [];
    for (const chunk of chunks) {
      const cached = cache.get(chunk.index);
      if (!cached || cached.hash !== chunk.hash) {
        const mapped = this.outlineMapper
          ? await this.outlineMapper({ chunk, template: p.template, llmConfig: this.llmConfig,
            timeoutMs: Math.min(12_000, this.summaryTimeoutMs), signal: this.closingController.signal })
          : await mapMeetingOutlineChunk({ chunk, template: p.template, llmConfig: this.llmConfig,
            timeoutMs: Math.min(12_000, this.summaryTimeoutMs), signal: this.closingController.signal });
        if (!mapped || typeof mapped.text !== 'string') throw new Error('invalid map result');
        cache.set(chunk.index, { hash: chunk.hash, text: String(mapped.text).slice(0, 1200) || chunk.text });
      }
      blockTranscript.push(cache.get(chunk.index).text);
    }
    const compressedTranscript = blockTranscript.filter(Boolean).join('\n\n');
    const raw = await this.outliner({
      transcript: compressedTranscript, template: p.template,
      elapsedMs: p.elapsedMs, title: p.title, marks,
      previous: prior?.previous ?? previous,
      llmConfig: this.llmConfig,
      timeoutMs: Math.min(DEFAULT_LLM_SUMMARY_TIMEOUT_MS, this.summaryTimeoutMs),
      signal: this.closingController.signal,
    });
    let outline = cleanMeetingOutline(withStableBranchIds(raw, prior?.outline ?? previous), {
      elapsedMs: p.elapsedMs, transcript, previous: prior?.outline ?? previous, requireTranscriptTimes: true,
    });
    if (!outline?.branches.length) throw new HomeError('OUTLINE_FAILED', '暂时无法整理会议大纲，请稍后重试');
    this.outlineCache.set(p.meetingId, { cache, outline, previous, template: p.template });
    while (this.outlineCache.size > 32) this.outlineCache.delete(this.outlineCache.keys().next().value);
    return { ok: true, outline };
  }

  async liveOutline(p) {
    fields(p, ['meetingId', 'title', 'elapsedMs', 'transcript', 'marks', 'previous', 'template']);
    validateSafeId(p.meetingId, '会议编号无效');
    const live = this.stream?.meetingId === p.meetingId ? this.stream : undefined;
    p = { ...p, template: normalizeMeetingTemplate(p.template === undefined ? live?.template : p.template) };
    if (p.title !== undefined && (typeof p.title !== 'string' || p.title.length > MAX_TITLE_CHARS)) {
      throw new HomeError('INVALID_REQUEST', '会议标题格式或长度无效');
    }
    if (!Number.isSafeInteger(p.elapsedMs) || p.elapsedMs < 0 || p.elapsedMs > MAX_DURATION_MS) {
      throw new HomeError('INVALID_REQUEST', '录音已进行时间无效');
    }
    if (typeof p.transcript !== 'string' || p.transcript.length > MAX_TRANSCRIPT_CHARS) {
      throw new HomeError('INVALID_REQUEST', '会议转写内容格式或长度无效');
    }
    const transcript = liveTranscriptWindow(p.transcript);
    const marks = validateStructuredMarks(p.marks) ?? [];
    const previous = p.previous === undefined ? undefined : validateMeetingOutline(p.previous);
    if (live?.source === 'computer') this.armStreamIdle(live);
    if (!this.llmConfig) {
      throw new HomeError('SUMMARY_UNAVAILABLE', '电脑上还没设置整理用的模型');
    }
    let outline;
    try {
      if (this.outlineMapper || this.outliner === outlineMeetingWithLlm) {
        const previousCall = this.outlineQueue.get(p.meetingId) ?? Promise.resolve();
        const run = previousCall.catch(() => {}).then(() => this.incrementalLiveOutline(p, transcript, marks, previous));
        const queueToken = run.catch(() => {});
        this.outlineQueue.set(p.meetingId, queueToken);
        try { return await run; }
        finally { if (this.outlineQueue.get(p.meetingId) === queueToken) this.outlineQueue.delete(p.meetingId); }
      }
      const raw = await this.outliner({
        transcript,
        elapsedMs: p.elapsedMs, template: p.template,
        title: p.title,
        marks,
        previous,
        llmConfig: this.llmConfig,
        timeoutMs: Math.min(DEFAULT_LLM_SUMMARY_TIMEOUT_MS, this.summaryTimeoutMs),
        signal: this.closingController.signal,
      });
      outline = cleanMeetingOutline(raw, { elapsedMs: p.elapsedMs, transcript, previous, requireTranscriptTimes: true });
    } catch {
      throw new HomeError('OUTLINE_FAILED', '暂时无法整理会议大纲，请稍后重试');
    }
    if (!outline?.branches.length) throw new HomeError('OUTLINE_FAILED', '暂时无法整理会议大纲，请稍后重试');
    return { ok: true, outline };
  }

  clearOrphanUploads() {
    const cutoff = this.now() - ORPHAN_UPLOAD_TTL_MS;
    let entries;
    try {
      entries = readdirSync(this.uploadsDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      // 逐个目录清理，单个坏目录不影响其他过期目录。
      try {
        const full = assertContainedPath(this.uploadsDir, join(this.uploadsDir, entry));
        if (entry.toLowerCase() === RECORDINGS_DIR || this.uploads.has(entry)) continue;
        // 只有整个目录都超过 24 小时未动才视为孤儿；新目录留给崩溃前的上传重试。
        let latestMtimeMs = 0;
        const stack = [full];
        while (stack.length > 0) {
          const path = stack.pop();
          const stat = statSync(path, { throwIfNoEntry: false });
          if (!stat) continue;
          latestMtimeMs = Math.max(latestMtimeMs, stat.mtimeMs);
          if (stat.isDirectory()) {
            for (const name of readdirSync(path)) stack.push(join(path, name));
          }
        }
        if (latestMtimeMs > cutoff) continue;
        rmSync(full, { recursive: true, force: true });
      } catch {
        // Best-effort cold-start cleanup.
      }
    }
  }

  clearOrphanMemoryTempFiles() {
    try {
      for (const name of readdirSync(this.meetingsMemoryDir)) {
        if (name.startsWith('.tmp-') || name.startsWith('.del-')) {
          const full = assertContainedPath(this.meetingsMemoryDir, join(this.meetingsMemoryDir, name));
          try { unlinkSync(full); } catch { /* ignore */ }
        }
      }
    } catch {
      // Best-effort cold-start cleanup.
    }
  }

  pruneExpiredUploads() {
    const cutoff = this.now() - UPLOAD_TTL_MS;
    for (const [uploadId, entry] of this.uploads) {
      if (!entry.transcribing && entry.updatedAt <= cutoff) {
        this.removeUpload(uploadId);
      }
    }
  }

  removeUpload(uploadId) {
    if (uploadId.toLowerCase() === RECORDINGS_DIR) return;
    const entry = this.uploads.get(uploadId);
    this.uploads.delete(uploadId);
    const dir = entry?.dir ?? assertContainedPath(this.uploadsDir, join(this.uploadsDir, uploadId));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  // 同一 uploadId 的分片写入与转写读取按提交顺序串行执行，避免读写竞争。
  runUploadSerial(entry, task) {
    const run = entry.queue.then(task, task);
    entry.queue = run.then(() => {}, () => {});
    return run;
  }

  async uploadChunk(p) {
    fields(p, ['uploadId', 'index', 'total', 'dataBase64', 'mimeType']);
    const uploadId = validateSafeId(p.uploadId, '上传编号无效');
    if (uploadId.toLowerCase() === RECORDINGS_DIR) invalid();
    if (!Number.isSafeInteger(p.total) || p.total < 1 || p.total > MAX_CHUNKS) {
      throw new HomeError('INVALID_REQUEST', '录音分片总数超出允许范围');
    }
    if (!Number.isSafeInteger(p.index) || p.index < 0 || p.index >= p.total) {
      throw new HomeError('INVALID_REQUEST', '录音分片序号无效');
    }
    if (typeof p.dataBase64 !== 'string' || !p.dataBase64.length || p.dataBase64.length > MAX_CHUNK_BASE64_LEN) {
      throw new HomeError('INVALID_REQUEST', '录音分片数据大小无效');
    }
    const cleanB64 = p.dataBase64.replace(/\s+/g, '');
    if (!cleanB64.length || cleanB64.length % 4 !== 0 || !BASE64_RE.test(cleanB64)) {
      throw new HomeError('INVALID_REQUEST', '录音分片编码无效');
    }
    const raw = Buffer.from(cleanB64, 'base64');
    if (raw.length === 0 || raw.length > MAX_CHUNK_RAW_BYTES) {
      throw new HomeError('INVALID_REQUEST', '录音分片字节长度无效');
    }

    let ext = '.m4a';
    if (p.mimeType !== undefined) {
      if (typeof p.mimeType !== 'string') invalid();
      const mapped = ALLOWED_MIME_TO_EXT.get(p.mimeType.trim().toLowerCase());
      if (!mapped) throw new HomeError('INVALID_REQUEST', '不支持的录音音频格式');
      ext = mapped;
    }

    this.pruneExpiredUploads();
    let entry = this.uploads.get(uploadId);
    if (!entry) {
      if (this.uploads.size >= MAX_ACTIVE_UPLOADS) {
        throw new HomeError('BUSY', '当前正在上传的会议录音过多，请稍后再试');
      }
      const dir = assertContainedPath(this.uploadsDir, join(this.uploadsDir, uploadId));
      await mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      entry = this.uploads.get(uploadId);
      if (!entry) {
        entry = {
          uploadId,
          dir,
          total: p.total,
          ext,
          createdAt: this.now(),
          updatedAt: this.now(),
          bytesByIndex: new Map(),
          totalBytes: 0,
          transcribing: false,
          queue: Promise.resolve(),
        };
        this.uploads.set(uploadId, entry);
      }
    }

    if (entry.transcribing) {
      throw new HomeError('BUSY', '该条录音正在转写中，请勿重复上传');
    }
    if (entry.total !== p.total) {
      throw new HomeError('INVALID_REQUEST', '录音分片总数与先前不一致');
    }
    if (p.mimeType !== undefined && entry.ext !== ext) {
      throw new HomeError('INVALID_REQUEST', '录音分片音频格式与先前不一致');
    }

    const previousBytes = entry.bytesByIndex.get(p.index) ?? 0;
    const projectedBytes = entry.totalBytes - previousBytes + raw.length;
    if (projectedBytes > MAX_UPLOAD_BYTES) {
      throw new HomeError('INVALID_REQUEST', '录音文件总大小超出限制');
    }

    const chunkName = `chunk-${String(p.index).padStart(4, '0')}.bin`;
    const chunkPath = assertContainedPath(entry.dir, join(entry.dir, chunkName));
    // 先写临时文件再原子 rename：并发重试同一分片时，读者只会看到完整的旧版或新版。
    await this.runUploadSerial(entry, async () => {
      const tmpPath = assertContainedPath(entry.dir, join(entry.dir, `.tmp-${chunkName}-${randomUUID().slice(0, 8)}`));
      try {
        await writeFile(tmpPath, raw, { mode: 0o600 });
        await rename(tmpPath, chunkPath);
      } finally {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
    });

    if (this.uploads.get(uploadId) !== entry || entry.transcribing) {
      throw new HomeError('BUSY', '该条录音上传状态已变更，请重试');
    }
    entry.bytesByIndex.set(p.index, raw.length);
    let recomputedTotal = 0;
    for (const size of entry.bytesByIndex.values()) recomputedTotal += size;
    if (recomputedTotal > MAX_UPLOAD_BYTES) {
      entry.bytesByIndex.delete(p.index);
      throw new HomeError('INVALID_REQUEST', '录音文件总大小超出限制');
    }
    entry.totalBytes = recomputedTotal;
    entry.updatedAt = this.now();

    return {
      ok: true,
      uploadId,
      index: p.index,
      total: entry.total,
      receivedCount: entry.bytesByIndex.size,
      complete: entry.bytesByIndex.size === entry.total,
    };
  }

  async transcribe(p) {
    fields(p, ['uploadId', 'title', 'durationMs', 'language', 'marks', 'template']);
    const template = normalizeMeetingTemplate(p.template);
    const marks = validateStructuredMarks(p.marks) ?? [];
    const uploadId = validateSafeId(p.uploadId, '上传编号无效');
    if (uploadId.toLowerCase() === RECORDINGS_DIR) invalid();
    let title;
    if (p.title !== undefined && p.title !== null) {
      if (typeof p.title !== 'string' || p.title.length > MAX_TITLE_CHARS) {
        throw new HomeError('INVALID_REQUEST', '会议标题格式无效');
      }
      title = p.title;
    }
    let durationMs = 0;
    if (p.durationMs !== undefined && p.durationMs !== null) {
      if (!Number.isSafeInteger(p.durationMs) || p.durationMs < 0 || p.durationMs > MAX_DURATION_MS) {
        throw new HomeError('INVALID_REQUEST', '会议时长无效');
      }
      durationMs = p.durationMs;
    }
    let language = 'zh';
    if (p.language !== undefined && p.language !== null) {
      if (typeof p.language !== 'string' || !ALLOWED_LANGUAGES.has(p.language.trim().toLowerCase())) {
        throw new HomeError('INVALID_REQUEST', '不支持的转写语言设置');
      }
      language = p.language.trim().toLowerCase();
    }

    this.pruneExpiredUploads();
    const entry = this.uploads.get(uploadId);
    if (!entry) {
      throw new HomeError('NOT_FOUND', '没有找到对应的录音上传任务，请重新上传');
    }
    if (entry.transcribing) {
      throw new HomeError('BUSY', '该条录音正在转写中，请稍候');
    }
    if (entry.bytesByIndex.size !== entry.total) {
      throw new HomeError('INVALID_REQUEST', '录音尚未上传完整，请等待分片上传完成后再转写');
    }
    if (this.activeTranscribes >= MAX_CONCURRENT_TRANSCRIBES) {
      throw new HomeError('BUSY', '电脑正在处理其他会议转写，请稍后再试');
    }

    entry.transcribing = true;
    this.activeTranscribes += 1;
    let succeeded = false;
    const outDir = assertContainedPath(entry.dir, join(entry.dir, `out-${randomUUID().slice(0, 8)}`));
    const audioPath = assertContainedPath(entry.dir, join(entry.dir, `audio${entry.ext}`));
    try {
      await mkdir(outDir, { recursive: true, mode: 0o700 });

      // 分片读取在串行锁内完成，确保不会读到写了一半的分片。
      await this.runUploadSerial(entry, async () => {
        for (let i = 0; i < entry.total; i += 1) {
          const chunkPath = assertContainedPath(entry.dir, join(entry.dir, `chunk-${String(i).padStart(4, '0')}.bin`));
          if (!existsSync(chunkPath)) {
            throw new HomeError('INVALID_REQUEST', '录音分片缺失，请重新上传后再转写');
          }
        }

        const handle = await open(audioPath, 'w', 0o600);
        try {
          for (let i = 0; i < entry.total; i += 1) {
            const chunkPath = assertContainedPath(entry.dir, join(entry.dir, `chunk-${String(i).padStart(4, '0')}.bin`));
            const buf = await readFile(chunkPath);
            await handle.write(buf);
          }
        } finally {
          await handle.close();
        }
      });

      const rawResult = await this.transcriber({
        audioPath,
        outDir,
        language,
        whisperBin: this.whisperBin,
        whisperModel: this.whisperModel,
        timeoutMs: this.transcribeTimeoutMs,
        signal: this.closingController.signal,
      });

      const hasRawSegments = Array.isArray(rawResult?.segments) && rawResult.segments.length > 0;
      let segments = filterWhisperSegments(rawResult?.segments, { language });
      // Only fall back to rawResult.text when Whisper produced no segment array at all.
      // If segments existed and were ALL filtered out as silence/hallucination, keep speechDetected=false.
      if (!hasRawSegments && typeof rawResult?.text === 'string' && rawResult.text.trim()) {
        segments = filterWhisperSegments([{ start: 0, end: durationMs / 1000, text: rawResult.text }], { language });
      }
      const inferredDurationMs = durationMs > 0
        ? durationMs
        : Math.round((segments.at(-1)?.end ?? 0) * 1000);

      const createdAt = this.now();
      let draft = buildMeetingDraft({
        title,
        durationMs: inferredDurationMs,
        createdAt,
        segments,
      });

      if (draft.speechDetected && this.summarizer && draft.meaningfulChars >= MIN_LLM_SUMMARY_SPEECH_CHARS) {
        try {
          const llmResult = await this.summarizer({
            template,
            transcript: draft.transcript,
            durationMs: inferredDurationMs,
            title,
            createdAt,
            marks,
            llmConfig: this.llmConfig,
            timeoutMs: this.summaryTimeoutMs,
            signal: this.closingController.signal,
          });
          draft = applyLlmMeetingSummary(draft, llmResult, {
            requestedTitle: title,
            durationMs: inferredDurationMs,
            createdAt,
            language,
          });
        } catch (err) {
          const reason = err?.message?.startsWith?.('HTTP_') ? err.message : (err?.name || 'Error');
          this.logger?.warn?.(`会议智能纪要大模型提炼失败（${reason}），已安全回退基础纪要草稿`);
        }
      }

      succeeded = true;
      return {
        ok: true,
        ...(p.template !== undefined && { template }),
        title: draft.title,
        brief: draft.brief,
        durationMs: inferredDurationMs,
        transcript: draft.transcript,
        summaryMd: draft.summaryMd,
        segments: draft.segments,
        chapters: draft.chapters,
        segmentCount: draft.segmentCount,
        speechDetected: draft.speechDetected,
        meaningfulChars: draft.meaningfulChars,
        lowInfo: draft.lowInfo,
        summarySource: draft.summarySource ?? 'fallback',
        ...(draft.summarySource === 'llm' && draft.minutes ? { minutes: draft.minutes, outline: draft.outline } : {}),
      };
    } finally {
      this.activeTranscribes = Math.max(0, this.activeTranscribes - 1);
      if (succeeded) {
        this.removeUpload(uploadId);
      } else {
        // Retain chunks until short TTL so client can retry transcribe without re-uploading 20MB.
        // 服务关闭（abort）同样视同失败：保留分片，下次启动后仍有机会重试。
        entry.transcribing = false;
        entry.updatedAt = this.now();
        await rm(outDir, { recursive: true, force: true }).catch(() => {});
        await rm(audioPath, { force: true }).catch(() => {});
      }
    }
  }

  // 只重新生成纪要：用手机上已有的逐字稿重跑整理，不动录音和逐字稿。
  async resummarize(p) {
    fields(p, ['title', 'durationMs', 'createdAt', 'segments', 'transcript', 'language', 'marks', 'template']);
    const template = normalizeMeetingTemplate(p.template);
    const marks = validateStructuredMarks(p.marks) ?? [];
    let title;
    if (p.title !== undefined && p.title !== null) {
      if (typeof p.title !== 'string' || p.title.length > MAX_TITLE_CHARS) {
        throw new HomeError('INVALID_REQUEST', '会议标题格式无效');
      }
      title = p.title;
    }
    let durationMs = 0;
    if (p.durationMs !== undefined && p.durationMs !== null) {
      if (!Number.isSafeInteger(p.durationMs) || p.durationMs < 0 || p.durationMs > MAX_DURATION_MS) {
        throw new HomeError('INVALID_REQUEST', '会议时长无效');
      }
      durationMs = p.durationMs;
    }
    const now = this.now();
    let createdAt = now;
    if (p.createdAt !== undefined && p.createdAt !== null) {
      if (!Number.isSafeInteger(p.createdAt) || p.createdAt <= 0 || p.createdAt > now + 86_400_000) {
        throw new HomeError('INVALID_REQUEST', '会议创建时间无效');
      }
      createdAt = p.createdAt;
    }
    let language = 'zh';
    if (p.language !== undefined && p.language !== null) {
      if (typeof p.language !== 'string' || !ALLOWED_LANGUAGES.has(p.language.trim().toLowerCase())) {
        throw new HomeError('INVALID_REQUEST', '不支持的转写语言设置');
      }
      language = p.language.trim().toLowerCase();
    }
    let segments = (validateStructuredSegments(p.segments) ?? [])
      .map((seg) => {
        const out = { start: seg.startMs / 1000, end: seg.endMs / 1000, text: seg.text };
        if (seg.speakerId) out.speakerId = seg.speakerId;
        if (seg.speakerLabel) out.speakerLabel = seg.speakerLabel;
        return out;
      });
    if (segments.length === 0 && p.transcript !== undefined && p.transcript !== null) {
      if (typeof p.transcript !== 'string' || p.transcript.length > MAX_TRANSCRIPT_CHARS) {
        throw new HomeError('INVALID_REQUEST', '会议转写内容格式或长度无效');
      }
      const text = stripMeetingTimestamps(p.transcript).trim();
      if (text) segments = [{ start: 0, end: durationMs / 1000, text }];
    }
    if (segments.length === 0) {
      throw new HomeError('INVALID_REQUEST', '这条会议没有可整理的文字');
    }
    segments = filterWhisperSegments(segments, { language });
    let draft = buildMeetingDraft({ title, durationMs, createdAt, segments });
    if (draft.speechDetected && this.summarizer && draft.meaningfulChars >= MIN_LLM_SUMMARY_SPEECH_CHARS) {
      try {
        const llmResult = await this.summarizer({
          template,
          transcript: draft.transcript,
          durationMs,
          title,
          createdAt,
          marks,
          llmConfig: this.llmConfig,
          timeoutMs: this.summaryTimeoutMs,
          signal: this.closingController.signal,
        });
        draft = applyLlmMeetingSummary(draft, llmResult, { requestedTitle: title, durationMs, createdAt, language });
      } catch (err) {
        const reason = err?.message?.startsWith?.('HTTP_') ? err.message : (err?.name || 'Error');
        this.logger?.warn?.(`会议纪要重新整理失败（${reason}）`);
      }
    }
    return {
      ok: true,
      ...(p.template !== undefined && { template }),
      title: draft.title,
      brief: draft.brief,
      summaryMd: draft.summaryMd,
      chapters: draft.chapters,
      meaningfulChars: draft.meaningfulChars,
      lowInfo: draft.lowInfo,
      summarySource: draft.summarySource ?? 'fallback',
      ...(draft.summarySource === 'llm' && draft.minutes ? { minutes: draft.minutes, outline: draft.outline } : {}),
    };
  }

  memoryFilePathFor(id, createdAt) {
    const safeId = validateSafeId(id, '会议编号无效');
    const { date } = formatShanghaiParts(createdAt);
    return assertContainedPath(this.meetingsMemoryDir, join(this.meetingsMemoryDir, `${date}-${safeId}.md`));
  }

  writeMemoryFileAtomic(record) {
    mkdirSync(this.meetingsMemoryDir, { recursive: true, mode: 0o700 });
    const targetPath = this.memoryFilePathFor(record.id, record.createdAt);
    const { dateTime } = formatShanghaiParts(record.createdAt);
    const bodyParts = [
      `<!-- vivic-meeting-id: ${record.id} -->`,
      `<!-- template: ${normalizeMeetingTemplate(record.template)} -->`,
      `<!-- recorded-at: ${dateTime} (Asia/Shanghai) | duration-ms: ${record.durationMs} -->`,
      '',
      record.summaryMd.trim(),
    ];
    if (record.transcript && !record.summaryMd.includes('## 完整转写')) {
      bodyParts.push('', '## 完整转写', '', record.transcript.trim());
    }
    const content = `${bodyParts.join('\n')}\n`;
    const tmpPath = assertContainedPath(this.meetingsMemoryDir, join(this.meetingsMemoryDir, `.tmp-${record.id}-${randomUUID()}.md`));
    let renamed = false;
    try {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, targetPath);
      renamed = true;
    } finally {
      if (!renamed && existsSync(tmpPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
    return targetPath;
  }

  findMemoryFilesFor(id, createdAt) {
    if (!existsSync(this.meetingsMemoryDir)) return [];
    const found = new Set();
    if (createdAt !== undefined) {
      const exactPath = this.memoryFilePathFor(id, createdAt);
      if (existsSync(exactPath)) found.add(exactPath);
    }
    for (const name of readdirSync(this.meetingsMemoryDir)) {
      const match = DATED_MEMORY_FILE_RE.exec(name);
      if (match && match[1] === id) {
        found.add(assertContainedPath(this.meetingsMemoryDir, join(this.meetingsMemoryDir, name)));
      }
    }
    return [...found];
  }

  saveMeeting(p) {
    fields(p, ['id', 'title', 'summaryMd', 'transcript', 'durationMs', 'createdAt', 'expectedUpdatedAt',
      'brief', 'segments', 'chapters', 'minutes', 'outline', 'marks', 'template']);
    const id = validateSafeId(p.id, '会议编号无效');
    if (p.expectedUpdatedAt !== undefined && (!Number.isSafeInteger(p.expectedUpdatedAt) || p.expectedUpdatedAt < 0)) invalid();
    if (typeof p.title !== 'string') throw new HomeError('INVALID_REQUEST', '会议标题必须是文字');
    const title = p.title.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
    if (!title || title.length > MAX_TITLE_CHARS) {
      throw new HomeError('INVALID_REQUEST', '会议标题不能为空且不超过 120 字');
    }
    if (typeof p.summaryMd !== 'string') throw new HomeError('INVALID_REQUEST', '会议纪要必须是文字');
    let summaryMd = p.summaryMd.trim();
    if (!summaryMd || summaryMd.length > MAX_SUMMARY_CHARS) {
      throw new HomeError('INVALID_REQUEST', '会议纪要不能为空且不能超过大小限制');
    }
    let transcript = '';
    if (p.transcript !== undefined && p.transcript !== null) {
      if (typeof p.transcript !== 'string' || p.transcript.length > MAX_TRANSCRIPT_CHARS) {
        throw new HomeError('INVALID_REQUEST', '会议转写内容格式或长度无效');
      }
      transcript = p.transcript;
    }
    let brief = '';
    if (p.brief !== undefined && p.brief !== null) {
      if (typeof p.brief !== 'string' || p.brief.length > MAX_BRIEF_CHARS) {
        throw new HomeError('INVALID_REQUEST', '会议摘要格式或长度无效');
      }
      brief = p.brief.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
    }
    const validatedSegments = validateStructuredSegments(p.segments);
    const validatedChapters = validateStructuredChapters(p.chapters);
    const validatedMarks = validateStructuredMarks(p.marks);
    let durationMs = 0;
    if (p.durationMs !== undefined && p.durationMs !== null) {
      if (!Number.isSafeInteger(p.durationMs) || p.durationMs < 0 || p.durationMs > MAX_DURATION_MS) {
        throw new HomeError('INVALID_REQUEST', '会议时长无效');
      }
      durationMs = p.durationMs;
    }
    return this.editMeeting(id, (existing, now) => {
      let createdAt = existing?.createdAt ?? now;
      if (!existing && p.createdAt !== undefined && p.createdAt !== null) {
        if (!Number.isSafeInteger(p.createdAt) || p.createdAt <= 0 || p.createdAt > now + 86_400_000) {
          throw new HomeError('INVALID_REQUEST', '会议创建时间无效');
        }
        createdAt = p.createdAt;
      }

      const segments = validatedSegments ?? existing?.segments ?? [];
      const chapters = validatedChapters ?? existing?.chapters ?? [];
      const minutes = validateMeetingMinutes(p.minutes ?? existing?.minutes);
      const outline = validateMeetingOutline(p.outline ?? existing?.outline);
      mergeTodoStates(minutes, existing, summaryMd, p);
      summaryMd = syncMeetingTodos(summaryMd, minutes?.todos);
      const marks = validatedMarks ?? existing?.marks ?? [];
      const resolvedBrief = brief || existing?.brief || '';
      const template = normalizeMeetingTemplate(p.template === undefined ? existing?.template : p.template);
      return { id, title, template, summaryMd, transcript, durationMs, createdAt, brief: resolvedBrief,
        segments, chapters, minutes, outline, marks };
    });
  }

  editMeeting(id, edit) {
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.store.getMeeting(id, { forUpdate: true });
      const now = this.now();
      const record = edit(existing, now);
      if (!record) {
        db.exec('ROLLBACK');
        return;
      }
      // A save and a card toggle can share a millisecond. Never reuse a version.
      record.updatedAt = existing ? Math.max(now, existing.updatedAt + 1) : now;
      // Include commit in the file-restore boundary. Never hold this lock across a card write.
      return this.persistMeeting(record, existing, () => db.exec('COMMIT'));
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  persistMeeting(record, existing, commit) {
    const targetPath = this.memoryFilePathFor(record.id, record.createdAt);
    const previousFileContent = existing && existsSync(targetPath) ? readFileSync(targetPath) : null;
    const savedPath = this.writeMemoryFileAtomic(record);
    try {
      const saved = this.store.saveMeeting(record);
      commit?.();
      return { ok: true, meeting: saved, memoryFile: basename(savedPath) };
    } catch (err) {
      if (previousFileContent !== null) {
        try { writeFileSync(savedPath, previousFileContent, { mode: 0o600 }); } catch { /* ignore */ }
      } else {
        try { unlinkSync(savedPath); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  updateTodos(meetingId, changes) {
    return this.editMeeting(meetingId, meeting => {
      if (!meeting) throw new HomeError('NOT_FOUND', '没有找到这条会议记录');
      const todos = meeting.minutes?.todos;
      if (!Array.isArray(todos)) invalid();
      const indexes = new Set(meeting.minutes.toggledIndexes);
      const updates = changes(todos);
      if (!updates.length) return;
      for (const { index, done } of updates) {
        todos[index].done = done;
        indexes.add(index);
      }
      meeting.minutes.toggledIndexes = [...indexes];
      meeting.summaryMd = syncMeetingTodos(meeting.summaryMd, todos);
      return meeting;
    })?.meeting;
  }

  toggleTodo(p, sync) {
    fields(p, ['meetingId', 'index', 'done', 'expectedText', 'todoId']);
    const meetingId = validateSafeId(p.meetingId, '会议编号无效');
    const { index, done, expectedText, todoId } = p;
    if (!Number.isSafeInteger(index) || index < 0 || typeof done !== 'boolean' ||
      (todoId !== undefined && (typeof todoId !== 'string' || !TODO_ID_RE.test(todoId))) ||
      (expectedText !== undefined && typeof expectedText !== 'string')) invalid();
    const meeting = this.updateTodos(meetingId, current => {
      if (todoId !== undefined && uniqueIndex(current, item => item.id === todoId) !== index) todoConflict();
      if (expectedText !== undefined && current[index]?.text !== expectedText) todoConflict();
      if (!current[index]) invalid();
      if (todoId === undefined && uniqueIndex(current, item => item.text === current[index].text) !== index) todoConflict();
      return [{ index, done }];
    });
    const todos = meeting.minutes.todos;
    const result = { ok: true, todoCount: todos.length, openTodoCount: todos.filter(item => !item.done).length, done };
    if (!sync) return result;
    return Promise.resolve().then(() => sync(meetingId, todos, index))
      .catch(() => this.logger?.warn('会议已保存，关联待办卡片同步失败')).then(() => result);
  }

  cardTodos(card, todos) {
    if (card?.type !== 'TodoCard' || card.readonlyChecklist) return [];
    const items = card.data?.record?.displayProps?.items;
    if (!Array.isArray(items)) return [];
    const matches = new Map();
    for (const row of items) {
      if (!row?.id || typeof row.text !== 'string' || typeof row.done !== 'boolean') continue;
      const todoIndex = cardTodoIndex(row, todos, items);
      if (todoIndex < 0) continue;
      matches.set(todoIndex, matches.has(todoIndex) ? null : { row, todoIndex, item: todos[todoIndex] });
    }
    return [...matches.values()].filter(Boolean);
  }

  syncFromCard(before, card) {
    const meetingId = card?.data?.meetingId;
    if (!meetingId || before?.data?.meetingId !== meetingId || before.type !== 'TodoCard') return;
    return this.updateTodos(validateSafeId(meetingId, '会议编号无效'), todos => {
      const previous = new Map(this.cardTodos(before, todos).map(match => [match.row.id, match]));
      const changes = [];
      for (const { row, item, todoIndex } of this.cardTodos(card, todos)) {
        const old = previous.get(row.id);
        if (old?.todoIndex === todoIndex && old.row.text === row.text && old.row.done !== row.done &&
            Boolean(item.done) !== row.done) changes.push({ index: todoIndex, done: row.done });
      }
      return changes;
    });
  }

  listMeetings(p = {}) {
    fields(p, ['limit']);
    let limit = 50;
    if (p.limit !== undefined && p.limit !== null) {
      if (!Number.isSafeInteger(p.limit) || p.limit < 1 || p.limit > 100) {
        throw new HomeError('INVALID_REQUEST', '查询条数必须是 1 到 100 之间的整数');
      }
      limit = p.limit;
    }
    return { ok: true, meetings: this.store.listMeetings(limit) };
  }

  getMeeting(p) {
    fields(p, ['id']);
    const id = validateSafeId(p.id, '会议编号无效');
    const meeting = this.store.getMeeting(id);
    if (!meeting) throw new HomeError('NOT_FOUND', '没有找到这条会议记录');
    return { ok: true, meeting };
  }

  deleteMeeting(p) {
    fields(p, ['id']);
    const id = validateSafeId(p.id, '会议编号无效');
    const existing = this.store.getMeeting(id);
    const files = this.findMemoryFilesFor(id, existing?.createdAt);
    const staged = [];
    try {
      for (const filePath of files) {
        const trashPath = assertContainedPath(
          this.meetingsMemoryDir,
          join(this.meetingsMemoryDir, `.del-${id}-${randomUUID()}.md`),
        );
        renameSync(filePath, trashPath);
        staged.push({ original: filePath, trash: trashPath });
      }
    } catch {
      for (const item of staged) {
        try { renameSync(item.trash, item.original); } catch { /* ignore */ }
      }
      throw new HomeError('DELETE_FAILED', '无法移除电脑端会议记忆文件，请稍后重试');
    }

    let deleted;
    try {
      deleted = this.store.deleteMeeting(id);
    } catch (err) {
      for (const item of staged) {
        try { renameSync(item.trash, item.original); } catch { /* ignore */ }
      }
      throw err;
    }
    for (const item of staged) {
      try { unlinkSync(item.trash); } catch { /* ignore */ }
    }
    return { ok: true, deleted: deleted || staged.length > 0 };
  }

  searchMeetingsForTool(input = {}) {
    fields(input, ['query', 'limit']);
    let query = '';
    if (input.query !== undefined && input.query !== null) {
      if (typeof input.query !== 'string' || input.query.length > 200) {
        throw new HomeError('INVALID_REQUEST', '搜索关键词无效');
      }
      query = input.query;
    }
    let limit = 8;
    if (input.limit !== undefined && input.limit !== null) {
      if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 20) {
        throw new HomeError('INVALID_REQUEST', '返回条数必须是 1 到 20 之间的整数');
      }
      limit = input.limit;
    }
    const meetings = this.store.searchMeetings(query, limit);
    return { ok: true, count: meetings.length, meetings };
  }

  getMeetingForTool(input = {}) {
    fields(input, ['id', 'includeTranscript']);
    const id = validateSafeId(input.id, '会议编号无效');
    if (input.includeTranscript !== undefined && typeof input.includeTranscript !== 'boolean') {
      throw new HomeError('INVALID_REQUEST', 'includeTranscript 必须是布尔值');
    }
    const meeting = this.store.getMeeting(id);
    if (!meeting) throw new HomeError('NOT_FOUND', '没有找到这条会议记录');
    const includeTranscript = input.includeTranscript === true;
    const truncated = includeTranscript && meeting.transcript.length > MAX_TOOL_TRANSCRIPT_CHARS;
    const transcript = includeTranscript
      ? (truncated ? `${meeting.transcript.slice(0, MAX_TOOL_TRANSCRIPT_CHARS).trimEnd()}\n…（转写全文共 ${meeting.transcript.length} 字，此处已截断）` : meeting.transcript)
      : undefined;
    return {
      ok: true,
      meeting: {
        id: meeting.id,
        template: meeting.template,
        title: meeting.title,
        summaryMd: meeting.summaryMd,
        durationMs: meeting.durationMs,
        createdAt: meeting.createdAt,
        updatedAt: meeting.updatedAt,
        ...(includeTranscript ? { transcript, transcriptTruncated: truncated } : { hasTranscript: meeting.transcript.length > 0 }),
      },
    };
  }

  close() {
    const session = this.stream;
    this.stream = undefined;
    if (session) {
      session.finishing = true;
      session.unbind?.();
      clearTimeout(session.timer);
      clearTimeout(session.limit);
      clearTimeout(session.asrReconnectTimer);
      clearTimeout(session.asrStableTimer);
      session.tap?.close?.();
      this.closeRecording(session);
      this.persistComputerDraft(session, {
        segments: [...session.segments.values()],
        durationMs: Math.round(session.audioMs ?? 0),
      });
      session.asr.close();
      clearTimeout(session.expiry);
    }
    this.finishedStreams.clear();
    this.livePool?.close();
    this.liveResults.clear();
    this.outlineQueue.clear();
    this.outlineCache.clear();
    clearInterval(this.sweepTimer);
    this.closingController.abort();
    // 不删除上传目录：未转写成功的分片保留在磁盘上，重启后可重试；
    // 过期目录交给下次冷启动的 clearOrphanUploads 按 24 小时 TTL 清理。
    this.uploads.clear();
  }
}
