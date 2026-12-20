// Keep real loopback sockets wherever possible. Some offline test runners deny
// even listen(0, '127.0.0.1'). In that case only, pair the client and server
// streams in this test process, leaving HTTP, WS, routing and auth intact.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, Server } from 'node:http';
import net from 'node:net';
import { duplexPair } from 'node:stream';
import { after, before, mock } from 'node:test';

const host = '127.0.0.1';
let restore;
after(() => restore?.());
before(async t => {
  const probe = net.createServer();
  try {
    probe.listen(0, host);
    await once(probe, 'listening');
    return probe.close();
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
  }

  t.diagnostic('本机端口监听被拒绝，HTTP 和 WebSocket 使用进程内双向流');
  const servers = new Map();
  let nextPort = 30000;
  const listen = mock.method(Server.prototype, 'listen', function (port, address, callback) {
    assert.equal(address, host);
    assert.equal(port, 0);
    const assigned = ++nextPort;
    const streams = new Set();
    servers.set(assigned, { server: this, streams });
    this.address = () => ({ address, family: 'IPv4', port: assigned });
    this.close = function (done) {
      servers.delete(assigned);
      for (const stream of streams) stream.destroy();
      if (done) this.once('close', done);
      process.nextTick(() => this.emit('close'));
      return this;
    };
    if (callback) this.once('listening', callback);
    process.nextTick(() => this.emit('listening'));
    return this;
  });
  function connect(options, callback) {
    assert.equal(options.host, host);
    const { server, streams } = servers.get(Number(options.port));
    const [client, peer] = duplexPair({ allowHalfOpen: false });
    for (const socket of [client, peer]) {
      socket.setNoDelay = socket.setTimeout = socket.setKeepAlive = socket.ref = socket.unref = () => socket;
      socket.destroySoon = () => socket.end();
      socket.remoteAddress = socket.localAddress = host;
      socket.once('close', () => {
        streams.delete(socket);
        (socket === client ? peer : client).destroy();
      });
      streams.add(socket);
    }
    server.emit('connection', peer);
    if (typeof callback === 'function' && this === net) client.once('connect', callback);
    process.nextTick(() => client.emit('connect'));
    return client;
  }
  const tcp = mock.method(net, 'connect', connect);
  const http = mock.method(Agent.prototype, 'createConnection', connect);
  restore = () => {
    for (const { server } of servers.values()) server.close();
    for (const fn of [listen, tcp, http]) fn.mock.restore();
  };
});
