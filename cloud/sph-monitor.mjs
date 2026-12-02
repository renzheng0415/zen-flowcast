#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { authenticate, boundedInt, listen, sendJson } from './common.mjs';
import { callWrapper } from './child.mjs';

function webhookUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  throw new Error('ZEN_CLOUD_EXPIRY_WEBHOOK_URL must be an HTTPS URL');
}

export function startMonitor({ env = process.env, invoke = callWrapper, sendWebhook = fetch } = {}) {
  const token = env.ZEN_CLOUD_MONITOR_TOKEN;
  if (!token) throw new Error('ZEN_CLOUD_MONITOR_TOKEN is required');
  const host = env.ZEN_CLOUD_MONITOR_HOST ?? '127.0.0.1';
  if (!['127.0.0.1', '::1'].includes(host)) throw new Error('ZEN_CLOUD_MONITOR_HOST must be a loopback address');
  const port = boundedInt(env.ZEN_CLOUD_MONITOR_PORT, 18111, 0, 65535, 'ZEN_CLOUD_MONITOR_PORT');
  const webhook = webhookUrl(env.ZEN_CLOUD_EXPIRY_WEBHOOK_URL);
  const intervalMs = boundedInt(env.ZEN_CLOUD_EXPIRY_POLL_SEC, 300, 30, 3600, 'ZEN_CLOUD_EXPIRY_POLL_SEC') * 1000;
  const alerted = new Set();
  let lastStatus;
  let cachedAt = 0;
  let pending;

  async function notifyExpiry(accounts) {
    for (const account of accounts) {
      if (['healthy', 'expiring_soon'].includes(account.status)) alerted.delete(account.id);
      if (account.status !== 'expired' || alerted.has(account.id)) continue;
      alerted.add(account.id);
      try {
        const response = await sendWebhook(webhook, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ account: account.id, status: 'expired', lastCheckAt: account.lastCheckAt }),
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error('Rejected');
      } catch {
        process.stderr.write('Expiry webhook delivery failed.\n');
      }
    }
  }

  function getStatus(force = false) {
    if (pending) return pending;
    if (!force && lastStatus && Date.now() - cachedAt < 15_000) return lastStatus;
    pending = (async () => {
      try {
        const status = await invoke(['keepalive', 'check', '--json']);
        lastStatus = Array.isArray(status.accounts) ? status : { ok: false, outcome: status.outcome };
        if (webhook && lastStatus.accounts) void notifyExpiry(lastStatus.accounts);
      } catch {
        lastStatus = { ok: false, outcome: 'status_unavailable' };
      } finally {
        cachedAt = Date.now();
        pending = undefined;
      }
      return lastStatus;
    })();
    return pending;
  }

  const server = listen(async (request, response) => {
    if (!authenticate(request, token)) {
      response.setHeader('www-authenticate', 'Bearer');
      return sendJson(response, 401, { ok: false, error: 'unauthorized' });
    }
    if (request.method !== 'GET' || !['/status', '/health'].includes(request.url)) {
      return sendJson(response, 404, { ok: false, error: 'not_found' });
    }
    const status = await getStatus();
    return sendJson(response, status.ok ? 200 : 503, request.url === '/health' ? { ok: status.ok } : status);
  }, host, port);
  if (webhook) {
    server.once('listening', () => {
      void getStatus(true);
      const timer = setInterval(() => void getStatus(true), intervalMs);
      server.once('close', () => clearInterval(timer));
    });
  }
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const server = startMonitor();
    server.on('error', () => {
      process.stderr.write('Status monitor could not bind the configured loopback address.\n');
      process.exitCode = 1;
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
