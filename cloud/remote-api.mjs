#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  authenticate, boundedInt, listen, loadAccounts, readJson, RequestError, sendJson, uploadCover, uploadFile, validateInput,
} from './common.mjs';
import { callWrapper } from './child.mjs';

const terminalStates = new Set(['succeeded', 'failed', 'blocked']);

export function startRemoteApi({ env = process.env, invoke = callWrapper } = {}) {
  const token = env.ZEN_CLOUD_API_TOKEN;
  const uploads = env.ZEN_CLOUD_UPLOADS_DIR;
  if (!token) throw new Error('ZEN_CLOUD_API_TOKEN is required');
  if (!uploads || !isAbsolute(uploads)) throw new Error('ZEN_CLOUD_UPLOADS_DIR must be an absolute path');
  const accounts = loadAccounts(env.ZEN_CLOUD_ACCOUNTS_JSON);
  const host = env.ZEN_CLOUD_API_HOST ?? '127.0.0.1';
  const port = boundedInt(env.ZEN_CLOUD_API_PORT, 18110, 0, 65535, 'ZEN_CLOUD_API_PORT');
  const capacity = boundedInt(env.ZEN_CLOUD_QUEUE_LIMIT, 8, 1, 64, 'ZEN_CLOUD_QUEUE_LIMIT');
  const history = boundedInt(env.ZEN_CLOUD_HISTORY_LIMIT, 100, 1, 500, 'ZEN_CLOUD_HISTORY_LIMIT');
  const jobs = new Map();
  const queue = [];
  const holds = new Map();
  let running = false;

  async function runQueue() {
    if (running) return;
    running = true;
    while (queue.length) {
      const { job, input } = queue.shift();
      const hold = holds.get(job.account);
      if (hold === 'needs_manual_verification' || (hold && job.action === 'publish')) {
        job.result = { ok: false, outcome: 'account_paused' };
        job.status = 'blocked';
      } else {
        job.status = 'running';
        job.startedAt = new Date().toISOString();
        try {
          job.result = await invoke([job.action], input);
        } catch {
          job.result = { ok: false, outcome: 'wrapper_unavailable' };
        }
        const outcome = job.result.outcome;
        if (outcome === 'needs_manual_verification' || (job.action === 'publish' &&
            ['publication_unconfirmed', 'timed_out', 'wrapper_unavailable', 'configuration_or_runtime_error'].includes(outcome))) {
          holds.set(job.account, outcome);
          job.status = 'blocked';
        } else {
          job.status = job.result.ok ? 'succeeded' : 'failed';
        }
      }
      job.finishedAt = new Date().toISOString();
      const completed = [...jobs.values()].filter((entry) => terminalStates.has(entry.status));
      for (const entry of completed.slice(0, Math.max(0, completed.length - history))) jobs.delete(entry.id);
    }
    running = false;
  }

  async function submit(request, response, action) {
    if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      throw new RequestError('content_type_must_be_json', 415);
    }
    const input = validateInput(action, await readJson(request), accounts);
    if (action === 'publish') {
      await uploadFile(uploads, input.video, 'video');
      if (input.cover !== undefined) await uploadCover(uploads, input.cover);
    }
    const hold = holds.get(input.account);
    if (hold === 'needs_manual_verification' || (hold && action === 'publish')) {
      throw new RequestError('account_paused', 409);
    }
    if (action === 'publish' && [...jobs.values()].some((job) =>
      job.action === action && job.account === input.account && job.publishAt === input.publishAt &&
      (!terminalStates.has(job.status) || job.status === 'succeeded' || job.status === 'blocked'))) {
      throw new RequestError('schedule_already_submitted', 409);
    }
    if (queue.length + Number(running) >= capacity) throw new RequestError('queue_full', 429);
    const job = {
      id: randomUUID(), action, account: input.account, status: 'queued', createdAt: new Date().toISOString(),
    };
    if (action === 'publish') job.publishAt = input.publishAt;
    jobs.set(job.id, job);
    queue.push({ job, input });
    sendJson(response, 202, job);
    void runQueue();
  }

  return listen(async (request, response) => {
    try {
      const { method, url } = request;
      if (method === 'GET' && url === '/health') return sendJson(response, 200, { ok: true });
      if (!authenticate(request, token)) {
        response.setHeader('www-authenticate', 'Bearer');
        return sendJson(response, 401, { ok: false, error: 'unauthorized' });
      }
      if (method === 'GET' && url === '/jobs') return sendJson(response, 200, { jobs: [...jobs.values()].reverse() });
      if (method === 'GET' && /^\/jobs\/[0-9a-f-]{36}$/.test(url)) {
        const job = jobs.get(url.slice('/jobs/'.length));
        if (job) return sendJson(response, 200, job);
      }
      if (method === 'POST' && ['/publish', '/sync'].includes(url)) return await submit(request, response, url.slice(1));
      return sendJson(response, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      if (error instanceof RequestError) {
        if (error.status === 413) response.setHeader('connection', 'close');
        return sendJson(response, error.status, { ok: false, error: error.code });
      }
      return sendJson(response, 500, { ok: false, error: 'internal_error' });
    }
  }, host, port);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const server = startRemoteApi();
    server.on('error', () => {
      process.stderr.write('Remote API could not bind the configured address.\n');
      process.exitCode = 1;
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
