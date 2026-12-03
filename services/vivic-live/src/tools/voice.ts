import type { ToolSpec } from '../providers/llm.ts';

interface Voice {
  id: string;
  label: string;
  gender: '男' | '女';
  styles: string[];
  aliases: string[];
}

export const VOICES: readonly Voice[] = [
  { id: 'zh_female_vv_uranus_bigtts', label: 'vivi', gender: '女', styles: ['自然', '亲切'], aliases: [] },
  { id: 'zh_female_xiaohe_uranus_bigtts', label: '小何', gender: '女', styles: ['温柔'], aliases: ['小河', '小禾'] },
  { id: 'zh_female_shuangkuaisisi_uranus_bigtts', label: '思思', gender: '女', styles: ['爽快', '活泼'], aliases: ['丝丝'] },
  { id: 'zh_male_m191_uranus_bigtts', label: '云舟', gender: '男', styles: ['沉稳'], aliases: ['云州'] },
  { id: 'zh_male_wennuanahu_uranus_bigtts', label: '阿虎', gender: '男', styles: ['温暖', '醇厚'], aliases: [] },
  { id: 'zh_male_shaonianzixin_uranus_bigtts', label: '梓辛', gender: '男', styles: ['清爽', '少年'], aliases: ['子欣'] },
];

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

/** The client protocol accepts exact IDs. Only the assistant interprets names and descriptions. */
export function voiceById(id: string) {
  return VOICES.find(v => v.id === id);
}

const VOICE_HINT_RE = /声音|音色|嗓音|声线|男声|女声|男生|女生|换声|变声|换回|刚才那个|上一个|换一个|换个|vivi|小何|小河|小禾|思思|丝丝|云舟|云州|阿虎|梓辛|子欣|温柔|爽快|活泼|沉稳|醇厚|少年/iu;

/** Only hold streaming TTS when the user's turn could plausibly ask for a voice switch. */
export function mayRequestVoiceChange(text: string) {
  return VOICE_HINT_RE.test(text);
}

type VoiceResult = { voice: Voice } | { reason: string };

export function resolveVoice(target: unknown, current: string, previous?: string): VoiceResult {
  const key = typeof target === 'string' ? target.trim().toLowerCase() : '';
  let voice = voiceById(key);
  if (key === 'previous') {
    if (!previous) return { reason: '还没有上一个声音可以换回。' };
    voice = voiceById(previous);
  } else if (key === 'other_gender') {
    const active = voiceById(current);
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
    voice = matches.find(v => v.id !== current) ?? matches[0];
  }
  if (!voice) return { reason: unsupported };
  if (voice.id === current) return { reason: `现在已经是${voice.label}的声音了。` };
  return { voice };
}
