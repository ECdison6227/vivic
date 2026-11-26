const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const evalRun = new RegExp('^hark-' + uuid + '$');
const prefix = 'agent:main:vivic-eval:';
const keyPattern = new RegExp('^(?:case:(' + uuid + ')|(?:clear-todo|edit-panel):(' + uuid + '):(?:[0-9a-f]{2})+)$');

// Only the host's admitted session key selects a store. Malformed reserved keys fail closed.
export function evalRunForSession(sessionKey) {
    const key = sessionKey?.toLowerCase();
    if (!key?.startsWith(prefix)) return undefined;
    const match = keyPattern.exec(key.slice(prefix.length));
    return match ? 'hark-' + (match[1] ?? match[2]) : null;
}
