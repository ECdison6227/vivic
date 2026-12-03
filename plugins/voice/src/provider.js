import { normalizeResolvedSecretInputString } from 'openclaw/plugin-sdk/secret-input';
import {
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
} from 'openclaw/plugin-sdk/realtime-voice-provider';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { VivicVoiceBridge } from './bridge.js';

const fields = manifest.configSchema.properties;
const formats = [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ, REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ];
const trimmed = (value) => typeof value === 'string' ? value.trim() || undefined : undefined;

function resolveConfig(cfg, raw = {}) {
  const defaults = cfg?.plugins?.entries?.['vivic-voice']?.config ?? {};
  return {
    apiKey: normalizeResolvedSecretInputString({
      value: raw.apiKey ?? defaults.apiKey,
      path: raw.apiKey == null ? 'plugins.entries.vivic-voice.config.apiKey' : 'talk.realtime.providers.vivic.apiKey',
    }) ?? trimmed(process.env.VIVIC_VOICE_KEY),
    model: trimmed(raw.model) ?? trimmed(defaults.model) ?? fields.model.default,
    url: trimmed(raw.url) ?? trimmed(defaults.url) ?? trimmed(process.env.VIVIC_VOICE_URL) ?? fields.url.default,
    voice: trimmed(raw.speakerVoice) ?? trimmed(raw.voice) ?? trimmed(defaults.voice),
    speaker: trimmed(raw.speakerId ?? raw.speaker ?? defaults.speaker),
    cards: typeof raw.cards === 'boolean' ? raw.cards : defaults.cards === true,
  };
}

export const vivicProvider = {
  id: 'vivic',
  label: 'Vivic 语音',
  defaultModel: fields.model.default,
  capabilities: {
    transports: ['gateway-relay'],
    inputAudioFormats: formats,
    outputAudioFormats: formats,
    supportsBargeIn: true,
    handlesInputAudioBargeIn: true,
    supportsToolCalls: true,
  },
  resolveConfig: ({ cfg, rawConfig }) => resolveConfig(cfg, rawConfig),
  isConfigured: ({ cfg, providerConfig }) => Boolean(resolveConfig(cfg, providerConfig).apiKey),
  createBridge(request) {
    if (request.autoRespondToAudio === false) throw new Error('语音服务全双工会话需要由提供方判断何时回复');
    const config = resolveConfig(request.cfg, request.providerConfig);
    if (!config.apiKey) throw new Error('缺少语音服务密钥');
    return new VivicVoiceBridge(request, config);
  },
};
