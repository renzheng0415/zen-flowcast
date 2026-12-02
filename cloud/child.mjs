import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundedInt, jsonObjects } from './common.mjs';

const wrapper = fileURLToPath(new URL('./zen-cloud.mjs', import.meta.url));
const outputLimit = 1024 * 1024;

export function runtimeSeconds(env, action) {
  if (action === 'keepalive') {
    return boundedInt(env.ZEN_CLOUD_STATUS_TIMEOUT_SEC, 45, 10, 120, 'ZEN_CLOUD_STATUS_TIMEOUT_SEC');
  }
  return boundedInt(env.ZEN_CLOUD_JOB_TIMEOUT_SEC, 780, 10, 1800, 'ZEN_CLOUD_JOB_TIMEOUT_SEC');
}

export function runChild(file, args, { timeoutMs, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0;
    let outputExceeded = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, output: '', launchFailed: true });
    });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size <= outputLimit) chunks.push(chunk);
      else outputExceeded = true;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output: outputExceeded ? '' : Buffer.concat(chunks).toString('utf8'), timedOut });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // A rejected or unavailable command can close stdin early.
      child.stdin.end(JSON.stringify(input));
    }
  });
}

export async function callWrapper(args, input) {
  const timeoutMs = (runtimeSeconds(process.env, args[0]) + 32) * 1000;
  const result = await runChild(process.execPath, [wrapper, ...args], { timeoutMs, input });
  const outcome = jsonObjects(result.output).at(-1);
  if (typeof outcome?.ok === 'boolean') return outcome;
  return { ok: false, outcome: result.timedOut ? 'timed_out' : 'wrapper_unavailable' };
}
