export const OFFICIAL_VOICE_URL = 'wss://edsionc.top/duplex/v1/realtime';

// Shared by the dialer and the installer so replacing a trial uses the same destination in both.
export function resolveVoiceConnection(layers, defaultUrl = OFFICIAL_VOICE_URL) {
  const firstUrl = candidates => candidates.find(layer => layer.url)?.url ?? defaultUrl;
  let trial;
  for (const [index, layer] of layers.entries()) {
    const key = layer.readKey();
    if (!key) continue;
    if (key.startsWith('vt_')) {
      trial ??= key;
      continue;
    }
    if (!trial) return { apiKey: key, url: firstUrl(layers) };
    // A paid key below a trial key must name its own endpoint when a higher
    // layer sets one: that higher URL may have been chosen only for the trial,
    // and inheriting it (or the default) could send the paid key elsewhere.
    const own = layers.slice(index).find(layer => layer.url)?.url;
    const url = own ?? defaultUrl;
    const target = URL.parse(url);
    const conflict = !target || layers.slice(0, index).some(higher => higher.url &&
      (own === undefined || URL.parse(higher.url)?.href !== target.href));
    return { apiKey: key, url, ...(conflict && { urlConflict: true }) };
  }
  return { apiKey: trial, url: firstUrl(layers) };
}

export function isLoopbackSocket(url) {
  return (url?.protocol === 'ws:' || url?.protocol === 'wss:') &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

export function isInstallTrialEndpoint(value) {
  // URL normalizes the hostname and default :443. Comparing href also
  // rejects credentials, query strings and fragments (including empty ones).
  const url = typeof value === 'string' ? URL.parse(value) : value;
  return url instanceof URL && url.href === OFFICIAL_VOICE_URL;
}
