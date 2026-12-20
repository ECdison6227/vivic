import { MIMEType } from 'node:util';
import { SpaceError } from './errors.js';

export function decodeSource(bytes, contentType) {
    const [a, b, c, d] = bytes;
    if ((a === 0xff && b === 0xfe && c === 0 && d === 0) || (a === 0 && b === 0 && c === 0xfe && d === 0xff))
        throw new SpaceError(400, '不支持 UTF-32 来源');
    let bom;
    if (a === 0xef && b === 0xbb && c === 0xbf) bom = 'utf-8';
    else if (a === 0xfe && b === 0xff) bom = 'utf-16be';
    else if (a === 0xff && b === 0xfe) bom = 'utf-16le';
    try {
        const charset = contentType ? new MIMEType(contentType).params.get('charset') : null;
        // A BOM can override a known encoding, but cannot validate an unsupported declaration.
        const declared = new TextDecoder(charset ?? 'utf-8', { fatal: true });
        const decoder = bom ? new TextDecoder(bom, { fatal: true }) : declared;
        return decoder.decode(bytes);
    } catch {
        throw new SpaceError(400, '来源编码不受支持或正文含有非法字节');
    }
}
