import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadAccounts } from './common.mjs';
import { startRemoteApi } from './remote-api.mjs';
import { startMonitor } from './sph-monitor.mjs';
import { projectStatus, publishMemory, publishOutcome } from './zen-cloud.mjs';

const token = Buffer.alloc(32, 42).toString('hex');
const accountConfig = JSON.stringify({
  channel: { platform: 'sph', group: 'local group', statusId: 'local identifier' },
  douyin: { platform: 'dy', group: 'unpublished local group' },
});
const minute = '2030-08-20 06:10';
const publishRequest = { account: 'channel', video: 'clip.mp4', title: '测试标题', publishAt: minute };

async function prepareHttp(t, server) {
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const { port } = server.address();
  return (path, { authenticated = true, body, method } = {}) => {
    const headers = authenticated ? { authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  };
}

const nextTick = () => new Promise(setImmediate);

function publishReceipt(overrides = {}) {
  const data = {
    channel: 'puppeteerFile-done', status: true, resultStatus: 'success',
    platformScheduled: true, publishAt: minute, publishSignal: 'url_changed', ...overrides,
  };
  return `Startup diagnostic\n${JSON.stringify(data)}\n`;
}

test('requires the native scheduling receipt, requested minute and navigation signal', () => {
  assert.deepEqual(publishOutcome({ code: 0, output: publishReceipt() }, minute), {
    ok: true, outcome: 'scheduled', publishAt: minute, evidence: 'native_form_readback_and_navigation',
  });
  for (const overrides of [{ platformScheduled: false }, { publishAt: '2030-08-20 06:11' }, { publishSignal: 'toast' }]) {
    assert.equal(publishOutcome({ code: 0, output: publishReceipt(overrides) }, minute).outcome, 'publication_unconfirmed');
  }
  assert.equal(publishOutcome({ code: 0, output: 'success\n' }, minute).outcome, 'publication_unconfirmed');
  assert.equal(publishOutcome({ code: 1, timedOut: true, output: publishReceipt() }, minute).outcome, 'timed_out');
  assert.equal(publishOutcome({ code: 5, output: '' }, minute).outcome, 'needs_manual_verification');
  assert.equal(publishOutcome({ code: 4, output: publishReceipt({ status: false, outcome: 'needs_manual_verification' }) }, minute).outcome,
    'needs_manual_verification');
  assert.equal(publishOutcome({ code: 4, output: publishReceipt({ status: false, needsAttention: true }) }, minute).outcome,
    'publication_unconfirmed');
});

test('declines publication before starting Electron when host memory is below the floor', () => {
  // 真实 RAM 达标且 swap 计入后总余量达标
  assert.equal(publishMemory('MemAvailable:  1957888 kB\nSwapFree: 0 kB\n').ok, true);
  // 真实 RAM 达标，靠 swap 补齐总余量
  assert.equal(publishMemory('MemAvailable:  1340952 kB\nSwapFree: 1759860 kB\n').ok, true);
  // 总余量够，但真实 RAM 低于 896 MiB 下限
  assert.equal(publishMemory('MemAvailable:  800000 kB\nSwapFree: 4000000 kB\n').ok, false);
  // swap 未启用，总余量按真实 RAM 计算仍不足 1912 MiB
  assert.equal(publishMemory('MemAvailable:  1216200 kB\n').ok, false);
  // 读不到 MemAvailable
  assert.equal(publishMemory('MemFree: 4000000 kB\n').ok, false);
  assert.deepEqual(publishMemory('MemAvailable:  1216200 kB\n').report,
    { availableKb: 1216200, swapFreeKb: 0, ramFloorKb: 917504 });
  assert.deepEqual(publishOutcome({ output: '', hostBusy: true }, minute), { ok: false, outcome: 'host_busy' });
});

test('remote API authenticates, confines uploads and pauses queued jobs after manual verification', async (t) => {
  const uploads = await mkdtemp(join(tmpdir(), 'zen-flowcast-cloud-test-'));
  t.after(() => rm(uploads, { force: true, recursive: true }));
  await writeFile(join(uploads, 'clip.mp4'), 'fixture');
  await symlink('/etc/hosts', join(uploads, 'link.mp4'));
  let finishPublish;
  const calls = [];
  const gate = new Promise((resolve) => { finishPublish = resolve; });
  const app = startRemoteApi({
    env: {
      ZEN_CLOUD_API_TOKEN: token, ZEN_CLOUD_UPLOADS_DIR: uploads, ZEN_CLOUD_ACCOUNTS_JSON: accountConfig,
      ZEN_CLOUD_API_PORT: '0', ZEN_CLOUD_QUEUE_LIMIT: '2',
    },
    invoke: async ([action], input) => {
      calls.push([action, input]);
      return action === 'publish' ? gate : { ok: true, outcome: 'synced', workCount: 8 };
    },
  });
  const request = await prepareHttp(t, app);
  const health = await request('/health', { authenticated: false });
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await request('/jobs', { authenticated: false })).status, 401);
  assert.equal((await request('/publish', { authenticated: false, body: publishRequest })).status, 401);

  for (const video of ['../clip.mp4', '/clip.mp4', 'https://example.com/clip.mp4', 'link.mp4']) {
    const invalid = await request('/publish', { body: { ...publishRequest, video } });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { ok: false, error: 'invalid_video_path' });
  }
  const first = await request('/publish', { body: publishRequest });
  assert.equal(first.status, 202);
  const { id } = await first.json();
  assert.equal((await request('/publish', { body: publishRequest })).status, 409);
  const queued = await request('/sync', { body: { account: 'channel' } });
  assert.equal(queued.status, 202);
  const queuedId = (await queued.json()).id;
  assert.equal((await request('/sync', { body: { account: 'douyin' } })).status, 429);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].title, '测试标题');

  finishPublish({ ok: false, outcome: 'needs_manual_verification' });
  await nextTick();
  const done = await request(`/jobs/${id}`);
  assert.equal((await done.json()).status, 'blocked');
  assert.equal((await (await request(`/jobs/${queuedId}`)).json()).result.outcome, 'account_paused');
  assert.equal((await request('/sync', { body: { account: 'channel' } })).status, 409);
  assert.equal(calls.length, 1);
  const unaffected = await request('/sync', { body: { account: 'douyin' } });
  assert.equal(unaffected.status, 202);
  await nextTick();
  const listing = await (await request('/jobs')).json();
  assert.equal(listing.jobs[0].status, 'succeeded');
  assert.ok(!JSON.stringify(listing).includes('local group'));
});

test('monitor authorizes reads, exposes only configured aliases and alerts only on expiry', async (t) => {
  const accounts = loadAccounts(accountConfig);
  const source = {
    ok: true, checkedAt: '2030-08-20T06:10:00Z',
    accounts: [
      { id: 'local identifier', label: 'private label', status: 'expired', cookie: 'private' },
      { id: 'unconfigured identifier', label: 'unknown account', status: 'expired' },
    ],
  };
  const status = projectStatus(source, accounts);
  assert.equal(status.checkedAt, Date.parse(source.checkedAt));
  assert.deepEqual(status.accounts[0], {
    id: 'channel', label: 'channel', status: 'expired', lastCheckAt: null, lastOkAt: null,
  });
  let checks = 0;
  const notifications = [];
  const app = startMonitor({
    env: { ZEN_CLOUD_MONITOR_TOKEN: token, ZEN_CLOUD_MONITOR_PORT: '0', ZEN_CLOUD_EXPIRY_WEBHOOK_URL: 'https://example.com/webhook' },
    invoke: async (args) => {
      assert.deepEqual(args, ['keepalive', 'check', '--json']);
      checks += 1;
      return status;
    },
    sendWebhook: async (_url, options) => {
      notifications.push(JSON.parse(options.body));
      return { ok: true };
    },
  });
  const request = await prepareHttp(t, app);
  assert.equal((await request('/status', { authenticated: false })).status, 401);
  assert.equal((await request('/health', { authenticated: false })).status, 401);
  assert.equal((await request('/status', { method: 'POST', body: {} })).status, 404);
  const response = await request('/status');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), status);
  const health = await request('/health');
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(checks, 1);
  assert.deepEqual(notifications, [{ account: 'channel', status: 'expired', lastCheckAt: null }]);
  assert.throws(() => startMonitor({ env: { ZEN_CLOUD_MONITOR_TOKEN: token, ZEN_CLOUD_MONITOR_HOST: '0.0.0.0' } }), /loopback/);
});
