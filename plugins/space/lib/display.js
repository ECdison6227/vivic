import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { SpaceError } from './errors.js';

export const spacePath = '/space';
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webp': 'image/webp', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function mountDisplay(file, data) {
    const ext = extname(file);
    if (ext !== '.html' && ext !== '.css' && !/^assets\/display-.*\.js$/.test(file)) return data;
    let source = data.toString().replaceAll('/display/assets/', spacePath + '/assets/');
    if (ext === '.js') {
        // Both builds use coreUrl(base, path) for authenticated fetches and
        // EventSource. Set only its empty local base, preserving explicit relay
        // URLs and the legacy transport's internal /api/core/cards allowlist.
        const coreBase = /return ([\w$]+)\.replace\(\/\\\/\+\$\/,(``|""|'')\)\+([\w$]+)\}/g;
        source = source.replace(coreBase, 'return ($1.replace(/\\/+$/,$2)||"' + spacePath + '")+$3}')
            // The unauthenticated pair-code calls do not go through coreUrl.
            .replaceAll('/api/display/pair/start', spacePath + '/api/display/pair/start')
            .replaceAll('/api/display/pair/poll', spacePath + '/api/display/pair/poll');
    }
    return Buffer.from(source);
}

export async function staticPage(req, res, path, root) {
    let file;
    if (path === '/' || path === '/index.html') file = 'index.html';
    else if (path === '/LICENSES.txt') file = 'LICENSES.txt';
    else {
        const asset = /^\/assets\/([\w.-]+\.(?:js|css|woff2|webp))$/.exec(path);
        if (!asset) throw new SpaceError(404, '未找到');
        file = 'assets/' + asset[1];
    }
    let data;
    try { data = mountDisplay(file, await readFile(join(root, file))); }
    catch (error) {
        if (error.code === 'ENOENT') throw new SpaceError(404, '未找到');
        throw error;
    }
    res.writeHead(200, {
        'Content-Type': mime[extname(file)], 'Content-Length': data.length,
        'Cache-Control': file === 'index.html' || file === 'LICENSES.txt' ? 'no-store' : 'public, max-age=31536000, immutable',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
}
