import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HomeError, invalid, unavailable } from './protocol.js';

// 主力 3 款高辨识度音色，get 默认只返回这三款。
const mainVoices = [
  { id: 'multi_female_vv_v3_uranus_bigtts', label: 'vivi', desc: '温和女声' },
  { id: 'multi_female_shuangkuaisisi_v3_uranus_bigtts', label: '思思', desc: '干练女声' },
  { id: 'multi_male_m191_v3_uranus_bigtts', label: '云舟', desc: '沉稳男声' },
];

// 兼容旧 6 款 speakerId 的 set 校验，历史配置不因精简而无法切换。
const legacyVoices = [
  'multi_female_vv_v3_uranus_bigtts',
  'multi_female_xiaohe_taiwan_v3_uranus_bigtts',
  'multi_female_shuangkuaisisi_v3_uranus_bigtts',
  'multi_male_m191_v3_uranus_bigtts',
  'multi_male_wennuanahu_v3_uranus_bigtts',
  'multi_male_shaonianzixin_v3_uranus_bigtts',
];

const supported = speaker => legacyVoices.includes(speaker);

// 试听静态 MP3 白名单映射：speaker -> 文件名，防路径穿越。
const SAMPLE_FILES = {
  'multi_female_vv_v3_uranus_bigtts': 'vivi.mp3',
  'multi_female_shuangkuaisisi_v3_uranus_bigtts': 'sisi.mp3',
  'multi_male_m191_v3_uranus_bigtts': 'yunzhou.mp3',
};

export async function getVoicePrefs(dispatch) {
  const { config } = await dispatch('config.get', {});
  const prefs = config?.talk?.realtime?.providers?.vivic;
  const defaults = config?.plugins?.entries?.['vivic-voice']?.config;
  const raw = prefs?.speakerId ?? prefs?.speaker ?? defaults?.speaker;
  const speaker = typeof raw === 'string' ? raw.trim() : undefined;
  return {
    speaker: supported(speaker) ? speaker : mainVoices[0].id,
    cards: typeof prefs?.cards === 'boolean' ? prefs.cards : defaults?.cards !== false,
    voices: mainVoices.map(voice => ({ ...voice })),
  };
}

export async function setVoicePrefs(p, dispatch) {
  const vivic = {};
  if (Object.hasOwn(p, 'speaker')) {
    if (!supported(p.speaker)) invalid();
    vivic.speaker = p.speaker;
    vivic.speakerId = null;
  }
  if (Object.hasOwn(p, 'cards')) {
    if (typeof p.cards !== 'boolean') invalid();
    vivic.cards = p.cards;
  }
  if (!Object.keys(vivic).length) invalid();
  const { hash } = await dispatch('config.get', {});
  if (typeof hash !== 'string' || !hash) unavailable();
  await dispatch('config.patch', {
    raw: JSON.stringify({ talk: { realtime: { providers: { vivic } } } }),
    baseHash: hash, response: 'summary',
  });
  return { ok: true };
}

export function voiceSample({ speaker }) {
  const filename = typeof speaker === 'string' && Object.hasOwn(SAMPLE_FILES, speaker) ? SAMPLE_FILES[speaker] : undefined;
  if (!filename) {
    throw new HomeError('UNAVAILABLE', '该音色暂未提供试听');
  }
  const path = join(fileURLToPath(new URL('../assets/voice-samples/', import.meta.url)), filename);
  try {
    const buffer = readFileSync(path);
    return { ok: true, mimeType: 'audio/mpeg', base64: buffer.toString('base64') };
  } catch {
    throw new HomeError('UNAVAILABLE', '该音色暂未提供试听');
  }
}
