'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

// Simulate a clean checkout and capture the requested bind address, without
// reserving the real desktop application's port on the test machine.
const { outputFiles } = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/server/index.js')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  external: ['./server', 'http'],
});

async function verify(config) {
  const calls = [];
  const app = { set(name, value) { assert.equal(name, 'port'); assert.equal(value, 30088); } };
  const http = {
    createServer(handler) {
      assert.equal(handler, app);
      const server = new EventEmitter();
      server.listen = (port, host) => {
        calls.push([port, host]);
        queueMicrotask(() => { server.listening = true; server.emit('listening'); });
      };
      server.close = () => { server.listening = false; queueMicrotask(() => server.emit('close')); };
      return server;
    },
  };
  const instance = { exports: {} };
  vm.runInNewContext(outputFiles[0].text, {
    module: instance, process: { env: config }, console,
    require(id) {
      if (id === './server') return app;
      if (id === 'http') return http;
      throw new Error(`Unexpected import ${id}`);
    },
  });
  const lifecycle = instance.exports.default;
  const initial = lifecycle.StatrServer();
  const concurrent = lifecycle.StatrServer();
  await Promise.all([initial, concurrent]);
  await lifecycle.StatrServer();
  assert.deepEqual(calls, [[30088, '127.0.0.1']]);
  await lifecycle.StopServer();
  await lifecycle.StatrServer();
  assert.deepEqual(calls, [[30088, '127.0.0.1'], [30088, '127.0.0.1']]);
  await lifecycle.StopServer();
}

(async () => {
  await verify({});
  await verify({ userConfig: {} });
  console.log('Clean checkout, concurrent start, reload and restart passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
