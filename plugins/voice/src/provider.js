import { normalizeResolvedSecretInputString } from 'openclaw/plugin-sdk/secret-input';
import {
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
} from 'openclaw/plugin-sdk/realtime-voice-provider';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { VivicVoiceBridge, VOICE_URL_CONFLICT_MESSAGE } from './bridge.js';
import { resolveVoiceConnection } from './trial-endpoint.js';

const fields = manifest.configSchema.properties;
const formats = [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ, REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ];
const trimmed = (value) => typeof value === 'string' ? value.trim() || undefined : undefined;

function resolveConnection(raw, defaults) {
  const layers = [
    {
      readKey: () => normalizeResolvedSecretInputString({ value: raw.apiKey, path: 'talk.realtime.providers.vivic.apiKey' }),
      url: trimmed(raw.url),
    },
    {
      readKey: () => normalizeResolvedSecretInputString({ value: defaults.apiKey, path: 'plugins.entries.vivic-voice.config.apiKey' }),
      url: trimmed(defaults.url),
    },
    { readKey: () => trimmed(process.env.VIVIC_VOICE_KEY), url: trimmed(process.env.VIVIC_VOICE_URL) },
  ];
  const connection = resolveVoiceConnection(layers, fields.url.default);
  // OpenClaw 会把已解析的配置传回 createBridge，此时 apiKey 已是正式密钥。
  if (raw.urlConflict === true) connection.urlConflict = true;
  return connection;
}

function resolveConfig(cfg, raw = {}) {
  const defaults = cfg?.plugins?.entries?.['vivic-voice']?.config ?? {};
  return {
    ...resolveConnection(raw, defaults),
    model: trimmed(raw.model) ?? trimmed(defaults.model) ?? fields.model.default,
    voice: trimmed(raw.speakerVoice) ?? trimmed(raw.voice) ?? trimmed(defaults.voice),
    speaker: trimmed(raw.speakerId ?? raw.speaker ?? defaults.speaker),
    cards: typeof raw.cards === 'boolean' ? raw.cards : defaults.cards !== false,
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
  resolveConfigAsync: async input => vivicProvider.resolveConfig(input),
  isConfiguredAsync: async input => vivicProvider.isConfigured(input),
  createBridge(request) {
    const config = resolveConfig(request.cfg, request.providerConfig);
    if (config.urlConflict) throw new Error(VOICE_URL_CONFLICT_MESSAGE);
    if (request.autoRespondToAudio === false) throw new Error('语音服务全双工会话需要由提供方判断何时回复');
    if (!config.apiKey) throw new Error('还没开通语音。在电脑重跑安装命令，可领免费试用或填密钥。');
    return new VivicVoiceBridge(request, config);
  },
};
