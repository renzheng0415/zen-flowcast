#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { jsonObjects, loadAccounts, readJson, RequestError, uploadCover, uploadFile, validateInput } from './common.mjs';
import { runChild, runtimeSeconds } from './child.mjs';

const keepaliveStates = new Set(['healthy', 'expiring_soon', 'expired', 'network_warn', 'unknown']);

// 发布进程实测峰值 1.1G、硬上限 1.4G。本机总内存 3.5G，只按真实 RAM 算永远过不了门槛，
// 因此把可换页的 swap 计入余量，同时保留 RAM 绝对下限，防止整机卡死。
const publishRamFloorKb = 896 * 1024;
const publishHeadroomKb = (1400 + 512) * 1024;

export function publishMemory(meminfo) {
  const available = Number(meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m)?.[1]);
  const swapFree = Number(meminfo.match(/^SwapFree:\s+(\d+)\s+kB$/m)?.[1] ?? 0);
  const report = { availableKb: available, swapFreeKb: swapFree, ramFloorKb: publishRamFloorKb };
  const ok = Number.isFinite(available) && available >= publishRamFloorKb
    && available + swapFree >= publishHeadroomKb;
  return { ok, report };
}

function runtimeConfig(env, action) {
  const binary = env.ZEN_CLOUD_BINARY;
  const lockFile = env.ZEN_CLOUD_LOCK_FILE ?? (env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, 'zen-flowcast.lock'));
  if (!binary || !isAbsolute(binary)) throw new Error('ZEN_CLOUD_BINARY must be an absolute path');
  if (!lockFile || !isAbsolute(lockFile)) throw new Error('ZEN_CLOUD_LOCK_FILE must be an absolute path');
  return { binary, lockFile, timeout: runtimeSeconds(env, action) };
}

async function invokeCli(argv, env) {
  const { binary, lockFile, timeout } = runtimeConfig(env, argv[0]);
  if (argv[0] === 'publish') {
    const meminfo = await readFile('/proc/meminfo', 'utf8').catch(() => '');
    const memory = publishMemory(meminfo);
    if (!memory.ok) {
      console.error(JSON.stringify({ event: 'host_busy', ...memory.report }));
      return { output: '', hostBusy: true };
    }
  }
  const unit = `zen-flowcast-cli-${randomUUID()}.service`;
  // systemd expands dollar expressions in ExecStart arguments unless they are escaped.
  const command = ['flock', '--no-fork', '--nonblock', '--conflict-exit-code', '75', lockFile,
    'xvfb-run', '--auto-servernum', binary, '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', 'cli', ...argv].map((arg) => arg.replaceAll('$', () => '$$'));
  const systemdArgs = [
    '--user', '--quiet', '--collect', '--wait', '--pipe', `--unit=${unit}`,
    `--working-directory=${dirname(binary)}`, '--property=Type=exec',
    '--property=MemoryHigh=1350M', '--property=MemoryMax=1400M',
    `--property=RuntimeMaxSec=${timeout}s`, '--property=TimeoutStopSec=10s',
  ];
  if (argv[0] === 'publish') systemdArgs.push('--property=CPUQuota=100%', '--property=Nice=5');
  if (argv[0] === 'keepalive') systemdArgs.push('--setenv=ZEN_FLOWCAST_KEEPALIVE_LOCAL_ONLY=1');
  systemdArgs.push('--', ...command);
  const result = await runChild('systemd-run', systemdArgs, { timeoutMs: (timeout + 16) * 1000 });
  if (result.timedOut) {
    await runChild('systemctl', ['--user', 'stop', unit], { timeoutMs: 10_000 });
  }
  return result;
}

function failed(outcome) {
  return { ok: false, outcome };
}

export function publishOutcome(result, minute) {
  if (result.hostBusy) return failed('host_busy');
  const messages = jsonObjects(result.output);
  const receipt = messages.filter((message) => message.channel === 'puppeteerFile-done').at(-1);
  if (result.code === 5 || messages.some((message) =>
    message.outcome === 'needs_manual_verification' ||
    ['login_required', 'needs_manual_verification'].includes(message.publishSignal))) {
    return failed('needs_manual_verification');
  }
  if (result.code === 75) return failed('busy');
  if (result.code === 2) return failed('invalid_publish_input');
  if (result.timedOut) return failed('timed_out');
  if (result.launchFailed) return failed('wrapper_unavailable');
  if (result.code !== 0 || receipt?.status !== true || receipt.resultStatus !== 'success' ||
      receipt.platformScheduled !== true || receipt.publishAt !== minute || receipt.publishSignal !== 'url_changed') {
    return failed('publication_unconfirmed');
  }
  return { ok: true, outcome: 'scheduled', publishAt: minute, evidence: 'native_form_readback_and_navigation' };
}

async function cleanVideo(root, upload, original) {
  try {
    const current = await uploadFile(root, upload, 'video');
    if (current.path !== original.path || current.dev !== original.dev || current.ino !== original.ino) return 'skipped';
    await unlink(current.path);
    return 'removed';
  } catch {
    return 'skipped';
  }
}

async function publish(input, accounts, env) {
  const request = validateInput('publish', input, accounts);
  const uploads = env.ZEN_CLOUD_UPLOADS_DIR;
  if (!uploads || !isAbsolute(uploads)) throw new Error('ZEN_CLOUD_UPLOADS_DIR must be an absolute path');
  const video = await uploadFile(uploads, request.video, 'video');
  const cover = request.cover === undefined ? undefined : await uploadCover(uploads, request.cover);
  const { platform, group } = accounts.get(request.account);
  const argv = [
    'publish', '-p', platform, '--phone', group, '-f', video.path, '-t', request.title,
    '--publish-at', `${request.publishAt}:00`, '--schedule-mode', 'platform', '--cs', request.creativeStatement,
  ];
  for (const [flag, value] of [
    ['--cover', cover?.path], ['--desc', request.description], ['--short-title', request.shortTitle],
    ['--tags', request.tags],
  ]) {
    if (value) argv.push(flag, value);
  }
  const result = publishOutcome(await invokeCli(argv, env), request.publishAt);
  if (result.ok && env.ZEN_CLOUD_CLEANUP_VIDEO === '1') {
    result.cleanup = await cleanVideo(uploads, request.video, video);
  }
  return result;
}

async function sync(input, accounts, env) {
  const request = validateInput('sync', input, accounts);
  const { platform, group } = accounts.get(request.account);
  const result = await invokeCli(['stats-sync', '-p', platform, '--phone', group, '--json'], env);
  const receipt = jsonObjects(result.output).filter((entry) => entry.action === 'sync').at(-1);
  if (result.code === 5 || receipt?.outcome === 'needs_manual_verification') return failed('needs_manual_verification');
  if (result.code === 75) return failed('busy');
  if (result.timedOut) return failed('timed_out');
  if (result.launchFailed) return failed('wrapper_unavailable');
  if (result.code !== 0 || receipt?.success !== true || !samePlatform(receipt.platform, platform) || receipt.group !== group) {
    return failed('sync_failed');
  }
  return { ok: true, outcome: 'synced', workCount: Number.isInteger(receipt.workCount) ? receipt.workCount : null };
}

const platformAlias = { dy: "抖音", sph: "视频号", douyin: "抖音", "video-channel": "视频号" };
function samePlatform(a, b) {
  const n = (v) => platformAlias[v] || v;
  return n(a) === n(b);
}

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const millis = new Date(value).getTime();
  return Number.isNaN(millis) ? null : millis;
}

export function projectStatus(receipt, accounts) {
  return {
    ok: receipt.ok === true,
    mode: 'local',
    checkedAt: timestamp(receipt.checkedAt),
    accounts: [...accounts].filter(([, account]) => account.platform === 'sph').map(([alias, account]) => {
      const id = account.statusId ?? account.group;
      const found = receipt.accounts.find((entry) => entry?.id === id) ??
        (!account.statusId && receipt.accounts.find((entry) => entry?.label === id));
      return {
        id: alias,
        label: alias,
        status: keepaliveStates.has(found?.status) ? found.status : 'unknown',
        lastCheckAt: timestamp(found?.lastCheckAt),
        lastOkAt: timestamp(found?.lastOkAt),
      };
    }),
  };
}

async function keepalive(accounts, env) {
  const result = await invokeCli(['keepalive', 'check', '--json'], env);
  if (result.code === 75) return failed('busy');
  if (result.timedOut) return failed('timed_out');
  const receipt = jsonObjects(result.output).filter((entry) =>
    typeof entry.ok === 'boolean' && 'checkedAt' in entry && Array.isArray(entry.accounts)).at(-1);
  if (!receipt) return failed('status_unavailable');
  return projectStatus(receipt, accounts);
}

async function main(args, env) {
  const accounts = loadAccounts(env.ZEN_CLOUD_ACCOUNTS_JSON);
  if (args.join(' ') === 'keepalive check --json') return keepalive(accounts, env);
  if (args.length === 1 && ['publish', 'sync'].includes(args[0])) {
    const input = await readJson(process.stdin);
    return args[0] === 'publish' ? publish(input, accounts, env) : sync(input, accounts, env);
  }
  process.stderr.write('Usage: node zen-cloud.mjs publish|sync < request.json, or keepalive check --json\n');
  return failed('invalid_command');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await main(process.argv.slice(2), process.env).catch((error) =>
    failed(error instanceof RequestError ? error.code : 'configuration_or_runtime_error'));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : result.outcome === 'needs_manual_verification' ? 5 : 1;
}
