export function cloudUrl(base, endpoint) {
  const url = new URL(base);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!((url.protocol === 'https:') || (loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.hash || url.search) {
    throw new Error('云端地址须使用 HTTPS，或经本机 SSH 转发使用 HTTP');
  }
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${endpoint}`;
  return url;
}

export async function fetchCloudStatus(config, endpoint = 'status') {
  if (!config.apiToken) throw new Error('请输入云端巡检访问令牌');
  const res = await fetch(cloudUrl(config.cloudBaseUrl, endpoint), {
    headers: { Authorization: `Bearer ${config.apiToken}` },
    redirect: 'error', signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`云端巡检返回 HTTP ${res.status}`);
  const status = await res.json();
  return {
    ok: status.ok === true, mode: 'cloud', checkedAt: Number(status.checkedAt) || null,
    accounts: Array.isArray(status.accounts) ? status.accounts.map((account) => ({
      id: String(account.id || ''), label: String(account.label || ''), status: String(account.status || 'unknown'),
      lastCheckAt: Number(account.lastCheckAt) || null, lastOkAt: Number(account.lastOkAt) || null,
    })) : [],
  };
}
