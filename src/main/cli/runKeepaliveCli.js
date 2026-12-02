import { parseKeepaliveArgs } from './parseKeepaliveArgs.js';
import { getSessionStatus } from '../services/sphKeepalive/index.js';

export async function runKeepaliveCli(args) {
  let options;
  try { options = parseKeepaliveArgs(args); }
  catch (error) { console.error(error.message); return 2; }
  if (options.help) { console.log('用法：cli keepalive status|check [--json]'); return 0; }
  try {
    const status = await getSessionStatus({ ...options, localOnly: process.env.ZEN_FLOWCAST_KEEPALIVE_LOCAL_ONLY === '1' });
    console.log(JSON.stringify(status));
    return status.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}
