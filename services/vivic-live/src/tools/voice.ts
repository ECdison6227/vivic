import type { ToolSpec } from '../providers/llm.ts';

interface Voice {
  id: string;
  label: string;
  gender: '男' | '女';
  styles: string[];
  aliases: string[];
  legacyIds?: readonly string[];
}

export const VOICES: readonly Voice[] = [
  { id: 'multi_female_vv_v3_uranus_bigtts', label: 'vivi', gender: '女', styles: ['自然', '亲切'], aliases: [], legacyIds: ['zh_female_vv_uranus_bigtts'] },
  { id: 'multi_female_xiaohe_taiwan_v3_uranus_bigtts', label: '小何', gender: '女', styles: ['温柔'], aliases: ['小河', '小禾'], legacyIds: ['zh_female_xiaohe_uranus_bigtts', 'multi_female_xiaohe_v3_uranus_bigtts'] },
  { id: 'multi_female_shuangkuaisisi_v3_uranus_bigtts', label: '思思', gender: '女', styles: ['爽快', '活泼'], aliases: ['丝丝'], legacyIds: ['zh_female_shuangkuaisisi_uranus_bigtts'] },
  { id: 'multi_male_m191_v3_uranus_bigtts', label: '云舟', gender: '男', styles: ['沉稳'], aliases: ['云州'], legacyIds: ['zh_male_m191_uranus_bigtts'] },
  { id: 'multi_male_wennuanahu_v3_uranus_bigtts', label: '阿虎', gender: '男', styles: ['温暖', '醇厚'], aliases: [], legacyIds: ['zh_male_wennuanahu_uranus_bigtts'] },
  { id: 'multi_male_shaonianzixin_v3_uranus_bigtts', label: '梓辛', gender: '男', styles: ['清爽', '少年'], aliases: ['子欣'], legacyIds: ['zh_male_shaonianzixin_uranus_bigtts'] },
];

/**
 * Verified bidirectional 2.0 <-> 3.0 Volcengine voice ID pairs (beyond the 6
 * built-in website voices). Only pairs whose 2.0 IDs exist in the official 2.0
 * voice catalog belong here; 3.0-only voices (e.g. dialect *voicedb_* voices)
 * are intentionally omitted so rolling back to seed-tts-2.0 fails fast instead
 * of fabricating an invalid 2.0 speaker ID.
 */
const VERIFIED_LEGACY_TO_V3: Record<string, string> = {
  zh_male_taocheng_uranus_bigtts: 'multi_male_taocheng_v3_uranus_bigtts',
  zh_male_xuanyijieshuo_uranus_bigtts: 'multi_male_xuanyijieshuo_v3_uranus_bigtts',
  zh_male_ruyayichen_uranus_bigtts: 'multi_male_ruyayichen_v3_uranus_bigtts',
  zh_male_sunwukong_uranus_bigtts: 'multi_male_sunwukong_v3_uranus_bigtts',
  zh_male_shenyeboke_uranus_bigtts: 'multi_male_shenyeboke_v3_uranus_bigtts',
  zh_male_qingcang_uranus_bigtts: 'multi_male_qingcang_v3_uranus_bigtts',
  zh_male_yangguangqingnian_uranus_bigtts: 'multi_male_yangguangqingnian_v3_uranus_bigtts',
  zh_male_youyoujunzi_uranus_bigtts: 'multi_male_youyoujunzi_v3_uranus_bigtts',
  zh_male_kailangdidi_uranus_bigtts: 'multi_male_kailangdidi_v3_uranus_bigtts',
  zh_male_yizhipiannan_uranus_bigtts: 'multi_male_yizhipiannan_v3_uranus_bigtts',
  zh_male_liangsangmengzai_uranus_bigtts: 'multi_male_liangsangmengzai_v3_uranus_bigtts',
  zh_male_lanyinmianbao_uranus_bigtts: 'multi_male_lanyinmianbao_v3_uranus_bigtts',
  zh_female_xiaoxue_uranus_bigtts: 'multi_female_xiaoxue_v3_uranus_bigtts',
  zh_female_yingyujiaoxue_uranus_bigtts: 'multi_female_yingyujiaoxue_v3_uranus_bigtts',
  zh_female_qiaopinv_uranus_bigtts: 'multi_female_qiaopinv_v3_uranus_bigtts',
  zh_female_shaoergushi_uranus_bigtts: 'multi_female_shaoergushi_v3_uranus_bigtts',
  zh_female_wenrouxiaoya_uranus_bigtts: 'multi_female_wenrouxiaoya_v3_uranus_bigtts',
  zh_female_wenroushunv_uranus_bigtts: 'multi_female_wenroushunv_v3_uranus_bigtts',
  zh_female_zhixingnv_uranus_bigtts: 'multi_female_zhixingnv_v3_uranus_bigtts',
  zh_female_xinlingjitang_uranus_bigtts: 'multi_female_xinlingjitang_v3_uranus_bigtts',
  zh_female_kefunvsheng_uranus_bigtts: 'multi_female_kefunvsheng_v3_uranus_bigtts',
  zh_female_tvbnv_uranus_bigtts: 'multi_female_tvbnv_v3_uranus_bigtts',
  zh_female_peiqi_uranus_bigtts: 'multi_female_peiqi_v3_uranus_bigtts',
  zh_female_mizai_uranus_bigtts: 'multi_female_mizai_v3_uranus_bigtts',
  zh_female_liuchangnv_uranus_bigtts: 'multi_female_liuchangnv_v3_uranus_bigtts',
  zh_female_chunribu_uranus_bigtts: 'multi_female_chunribu_v3_uranus_bigtts',
  en_male_tim_uranus_bigtts: 'multi_male_tim_v3_uranus_bigtts',
  en_female_dacey_uranus_bigtts: 'multi_female_dacey_v3_uranus_bigtts',
  en_female_stokie_uranus_bigtts: 'multi_female_stokie_v3_uranus_bigtts',
  en_male_jamie_uranus_bigtts: 'multi_male_jamie_v3_uranus_bigtts',
  en_female_sarah_uranus_bigtts: 'multi_female_sarah_v3_uranus_bigtts',
  en_female_lisa_uranus_bigtts: 'multi_female_lisa_v3_uranus_bigtts',
  es_male_mariano_uranus_bigtts: 'multi_male_mariano_v3_uranus_bigtts',
};

const VERIFIED_V3_TO_LEGACY: Record<string, string> = Object.fromEntries(
  Object.entries(VERIFIED_LEGACY_TO_V3).map(([v2, v3]) => [v3, v2]),
);

const LEGACY_VOLC_SPEAKER_RE = /(?:_(?:uranus|moon|mars|saturn)_bigtts$|^BV\d+_)/i;

export const DEFAULT_VOICE = VOICES[0];
export const voiceMenu = VOICES.map(v =>
  `${v.label}（${[...v.aliases, v.styles.join('') + v.gender + '声'].join('、')}）`).join('、');
const unsupported = `目前只支持${VOICES.map(v => v.label).join('、')}这六个声音，无法使用其他音色或复刻名人声音。`;

export const changeVoiceTool: ToolSpec = {
  type: 'function',
  function: {
    name: 'change_voice',
    description: '用户要求换声音时立即调用。调用前不要输出文字。名人或指定的表外声音按原名传入，不要擅自换成相似音色。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '目标音色 ID、名称、别名、风格或性别。previous 换回上一个声音，other_gender 切换到另一性别。' },
        spoken_reply: { type: 'string', description: '可选，切换成功后用新声音说的一句简短确认。' },
      },
      required: ['target'],
    },
  },
};

/** The client protocol accepts exact IDs (including legacy 2.0 IDs mapped to 3.0). Only the assistant interprets names and descriptions. */
export function voiceById(id: string) {
  return VOICES.find(v => v.id === id || v.legacyIds?.includes(id));
}

export function isLegacyV2VoiceId(id: string): boolean {
  if (id.endsWith('_v3_uranus_bigtts')) return false;
  return LEGACY_VOLC_SPEAKER_RE.test(id);
}

export function canonicalVoiceId(id: string): string {
  const builtin = voiceById(id);
  if (builtin) return builtin.id;
  if (Object.hasOwn(VERIFIED_LEGACY_TO_V3, id)) return VERIFIED_LEGACY_TO_V3[id];
  return id;
}

/** True when `id` looks like a Volcengine 1.0/2.0 voice ID with no verified 3.0 counterpart. */
export function isUnmappedLegacyVolcVoiceId(id: string): boolean {
  if (!isLegacyV2VoiceId(id)) return false;
  return canonicalVoiceId(id) === id;
}

export function legacyVoiceId(id: string): string {
  const builtin = voiceById(id);
  if (builtin?.legacyIds?.[0]) return builtin.legacyIds[0];
  if (Object.hasOwn(VERIFIED_V3_TO_LEGACY, id)) return VERIFIED_V3_TO_LEGACY[id];
  return id;
}

/** True when `id` is a 3.0 voice ID with no verified 2.0 counterpart. */
export function isUnmappedV3VolcVoiceId(id: string): boolean {
  if (!id.endsWith('_v3_uranus_bigtts')) return false;
  return legacyVoiceId(id) === id;
}

const VOICE_HINT_RE = /声音|音色|嗓音|声线|男声|女声|男生|女生|换声|变声|换回|刚才那个|上一个|换一个|换个|vivi|小何|小河|小禾|思思|丝丝|云舟|云州|阿虎|梓辛|子欣|温柔|爽快|活泼|沉稳|醇厚|少年/iu;

/** Only hold streaming TTS when the user's turn could plausibly ask for a voice switch. */
export function mayRequestVoiceChange(text: string) {
  return VOICE_HINT_RE.test(text);
}

type VoiceResult = { voice: Voice } | { reason: string };

export function resolveVoice(target: unknown, current: string, previous?: string): VoiceResult {
  const currentId = canonicalVoiceId(current);
  const key = typeof target === 'string' ? target.trim().toLowerCase() : '';
  let voice = voiceById(key);
  if (key === 'previous') {
    if (!previous) return { reason: '还没有上一个声音可以换回。' };
    voice = voiceById(previous);
  } else if (key === 'other_gender') {
    const active = voiceById(currentId);
    if (!active) return { reason: '当前音色的性别未知，请指定男声或女声。' };
    voice = VOICES.find(v => v.gender !== active.gender);
  } else if (!voice) {
    // Match the entire description. A celebrity name followed by “的男声” must still be rejected.
    const description = key.replace(/^(?:切换|换)(?:成|到|为|个)?/u, '')
      .replace(/(?:声音|音色|嗓音)$/u, '').replace(/的$/u, '')
      .replace(/^male$/, '男').replace(/^female$/, '女');
    const genderSuffix = description.match(/(男|女)(?:生|性|声)?$/u);
    const gender = genderSuffix?.[1];
    const styleOrName = description.slice(0, genderSuffix?.index ?? description.length).replace(/(?:一点|点)?的?$/u, '');
    const matches = VOICES.filter(v => {
      if (gender && gender !== v.gender) return false;
      if (!styleOrName) return !!gender;
      return v.label === styleOrName || v.aliases.includes(styleOrName) ||
        v.styles.includes(styleOrName) || v.styles.join('') === styleOrName;
    });
    voice = matches.find(v => v.id !== currentId) ?? matches[0];
  }
  if (!voice) return { reason: unsupported };
  if (voice.id === currentId) return { reason: `现在已经是${voice.label}的声音了。` };
  return { voice };
}
