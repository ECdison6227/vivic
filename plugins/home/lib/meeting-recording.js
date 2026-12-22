import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { HomeError } from './protocol.js';

export const RECORDINGS_DIR = 'mac-recordings';
const bytesPerSecond = 32000;

function writeAt(fd, buf, offset) {
  for (let i = 0; i < buf.length;) {
    const n = writeSync(fd, buf, i, buf.length - i, offset + i);
    if (!n) throw new Error('录音写入失败');
    i += n;
  }
}

// Single writer. Positional writes never move the append offset when patching
// the RIFF sizes. The last complete checkpoint remains playable after a crash.
export class MeetingRecording {
  bytes = 0;
  checkpoint = 0;

  constructor(uploadsDir, meetingId) {
    const dir = join(uploadsDir, RECORDINGS_DIR);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) throw new Error();
      this.fd = openSync(join(dir, meetingId + '.wav'), 'wx', 0o600);
      this.flush();
    } catch (err) {
      if (this.fd !== undefined) closeSync(this.fd);
      throw new HomeError('UNAVAILABLE', err.code === 'EEXIST'
        ? '该会议已有电脑录音，请使用新的会议编号' : '无法创建电脑录音文件');
    }
  }

  append(pcm) {
    writeAt(this.fd, pcm, 44 + this.bytes);
    this.bytes += pcm.length;
    if (this.bytes - this.checkpoint >= bytesPerSecond) this.flush();
  }

  flush() {
    const h = Buffer.alloc(44);
    h.write('RIFF');
    h.writeUInt32LE(36 + this.bytes, 4);
    h.write('WAVEfmt ', 8);
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);
    h.writeUInt16LE(1, 22);
    h.writeUInt32LE(16000, 24);
    h.writeUInt32LE(bytesPerSecond, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36);
    h.writeUInt32LE(this.bytes, 40);
    writeAt(this.fd, h, 0);
    fsyncSync(this.fd);
    this.checkpoint = this.bytes;
  }

  close() {
    if (this.fd === undefined) return;
    try { this.flush(); }
    finally {
      const fd = this.fd;
      this.fd = undefined;
      closeSync(fd);
    }
  }
}
