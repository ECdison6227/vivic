// Replay is read lazily. Live events arriving while a reader is backpressured
// queue behind replay, so ready/version is always followed by newer changes.
export function eventStream(res, initial, { cards, device, onClose, now }) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    const queue = [];
    let bytes = 0, blocked = false;
    const replay = initial[Symbol.iterator]();
    const encode = (event, value) => 'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n';

    function pump() {
        blocked = false;
        while (!res.destroyed) {
            const next = replay.next();
            let frame;
            if (!next.done) frame = encode(...next.value);
            else if (queue.length) {
                frame = queue.shift();
                bytes -= Buffer.byteLength(frame);
            } else break;
            if (!res.write(frame)) {
                blocked = true;
                res.once('drain', pump);
                break;
            }
        }
    }

    function send(event, value) {
        if (res.destroyed) return;
        if (device.expiresAt && device.expiresAt <= now()) return res.destroy();
        const frame = encode(event, value);
        const length = Buffer.byteLength(frame);
        if (blocked && (queue.length >= (cards ? 500 : 64) || bytes + length > 8_000_000)) return res.destroy();
        queue.push(frame);
        bytes += length;
        if (!blocked) pump();
        if (cards) timer.refresh();
    }
    const timer = setInterval(() => send('ping', {}), 25_000);
    res.once('close', () => {
        clearInterval(timer);
        res.off('drain', pump);
        onClose();
    });
    pump();
    return { send, close: () => res.destroy() };
}
