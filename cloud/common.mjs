import { createHash, timingSafeEqual } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';

export class RequestError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function boundedInt(value, fallback, min, max, name) {
  const text = value ?? String(fallback);
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(number) || number < min || number > max) {
    throw new Error(`Invalid ${name}`);
  }
  return number;
}

export function loadAccounts(value) {
  const accounts = new Map();
  try {
    const entries = JSON.parse(value ?? '{}');
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error();
    for (const [alias, config] of Object.entries(entries)) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(alias) || !config ||
          !['dy', 'sph'].includes(config.platform) || !config.group ||
          typeof config.group !== 'string' || /[\u0000-\u001f]/.test(config.group) ||
          (config.statusId !== undefined && (typeof config.statusId !== 'string' || !config.statusId))) {
        throw new Error();
      }
      accounts.set(alias, { platform: config.platform, group: config.group, statusId: config.statusId });
    }
  } catch {
    throw new Error('Invalid ZEN_CLOUD_ACCOUNTS_JSON');
  }
  return accounts;
}

const publishFields = new Set([
  'account', 'video', 'cover', 'title', 'description', 'shortTitle', 'tags', 'creativeStatement', 'publishAt',
]);
const syncFields = new Set(['account']);

function text(value, max, field, required = false) {
  if ((!required && value === undefined) || (typeof value === 'string' &&
      value.length <= max && !value.includes('\0') && (!required || value.trim().length))) return value;
  throw new RequestError(`invalid_${field}`);
}

function scheduleMinute(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::00)?$/.test(value)) {
    throw new RequestError('invalid_publish_at');
  }
  const minute = value.slice(0, 16);
  const check = new Date(`${minute.replace(' ', 'T')}:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 16).replace('T', ' ') !== minute) {
    throw new RequestError('invalid_publish_at');
  }
  return minute;
}

export function validateInput(action, input, accounts) {
  const fields = action === 'publish' ? publishFields : syncFields;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !fields.has(key))) {
    throw new RequestError('invalid_request');
  }
  const account = accounts.get(input.account);
  if (!account) throw new RequestError('unknown_account');
  if (action === 'sync') return { account: input.account };

  const creativeStatement = input.creativeStatement ?? 'none';
  if (!['none', 'ai_generated', 'fiction', 'marketing', 'personal_opinion', 'repost'].includes(creativeStatement)) {
    throw new RequestError('invalid_creative_statement');
  }
  return {
    account: input.account,
    video: text(input.video, 1024, 'video', true),
    cover: text(input.cover, 1024, 'cover'),
    title: text(input.title, 200, 'title', true),
    description: text(input.description, 4000, 'description'),
    shortTitle: text(input.shortTitle, 32, 'short_title'),
    tags: text(input.tags, 200, 'tags'),
    creativeStatement,
    publishAt: scheduleMinute(input.publishAt),
  };
}

const videoExtensions = new Set(['.mp4', '.mov']);
const coverExtensions = new Set(['.jpg', '.jpeg', '.png']);

export async function uploadFile(root, value, field) {
  const error = new RequestError(`invalid_${field}_path`);
  const segments = value.split('/');
  const extensions = field === 'video' ? videoExtensions : coverExtensions;
  if (isAbsolute(value) || /[\\:\u0000-\u001f]/.test(value) ||
      segments.some((segment) => !segment || segment === '.' || segment === '..') ||
      !extensions.has(extname(value).toLowerCase())) throw error;

  try {
    const canonicalRoot = await realpath(root);
    const candidate = resolve(canonicalRoot, value);
    const inside = relative(canonicalRoot, candidate);
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw error;
    const [canonicalFile, info] = await Promise.all([realpath(candidate), lstat(candidate)]);
    if (canonicalFile !== candidate || !info.isFile() || info.nlink !== 1) throw error;
    return { path: candidate, dev: info.dev, ino: info.ino };
  } catch {
    throw error;
  }
}

export async function uploadCover(root, value) {
  const cover = await uploadFile(root, value, 'cover');
  const named = /^cover_(4x3|3x4)\.(?:jpe?g|png)$/i.exec(basename(value));
  if (!named) return cover;
  const siblingName = named[1].toLowerCase() === '4x3' ? '3x4' : '4x3';
  const siblingPattern = new RegExp(`^cover_${siblingName}\\.(?:jpe?g|png|webp)$`, 'i');
  const siblings = await readdir(dirname(cover.path), { withFileTypes: true });
  for (const sibling of siblings) {
    if (!sibling.isFile() || !siblingPattern.test(sibling.name)) continue;
    const siblingPath = dirname(value) === '.' ? sibling.name : `${dirname(value)}/${sibling.name}`;
    await uploadFile(root, siblingPath, 'cover');
  }
  return cover;
}

export async function readJson(stream, limit = 24 * 1024) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) throw new RequestError('body_too_large', 413);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError('invalid_json');
  }
}

export function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export function authenticate(request, token) {
  const expected = createHash('sha256').update(`Bearer ${token}`).digest();
  const presented = createHash('sha256').update(request.headers.authorization ?? '').digest();
  return timingSafeEqual(expected, presented);
}

export function listen(handler, host, port) {
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, handler);
  server.listen(port, host);
  return server;
}

export function jsonObjects(output) {
  const objects = [];
  for (const match of output.matchAll(/^\{(?:[^\r\n]*\}|\r?\n[\s\S]*?^\})[ \t\r]*$/gm)) {
    try {
      objects.push(JSON.parse(match[0]));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return objects;
}
