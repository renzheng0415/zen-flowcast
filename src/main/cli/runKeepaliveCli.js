import { parseKeepaliveArgs, keepaliveHelpText } from './parseKeepaliveArgs.js';
import { getSessionStatus } from '../services/sphKeepalive/index.js';
import { probeTalentBridge, reviveSphViaTalent, resolveSphTarget } from '../services/sphKeepalive/talentBridge.js';
import { patchAccountStatus } from '../services/sphKeepalive/store.js';

export async function runKeepaliveCli(args) {
  let options;
  try {
    options = parseKeepaliveArgs(args);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (options.help) {
    console.log(keepaliveHelpText);
    return 0;
  }

  try {
    if (options.action === 'probe-talent' || options.action === 'revive') {
      const target = resolveSphTarget();
      if (!target) {
        console.log(JSON.stringify({ ok: false, outcome: 'no_sph_account' }));
        return 1;
      }
      if (options.action === 'probe-talent') {
        const probe = await probeTalentBridge({
          partition: target.partition,
          accountId: target.accountId,
          phone: target.phone,
        });
        console.log(
          JSON.stringify({
            ok: Boolean(probe.ok),
            action: 'probe-talent',
            label: target.label,
            partition: target.partition,
            result: probe.result,
            status: probe.status ?? null,
            errCode: probe.errCode ?? null,
            finderCount: probe.finderCount ?? null,
            finder: probe.finder || null,
            talentMagicReadable: probe.talentMagicReadable === true,
            anchors: probe.anchors
              ? {
                  ok: probe.anchors.ok,
                  expiresAt: probe.anchors.expiresAt,
                  names: (probe.anchors.anchors || []).map((a) => a.name),
                  persistent: (probe.anchors.anchors || []).every((a) => a.persistent),
                }
              : null,
            ms: probe.ms,
          })
        );
        return probe.ok ? 0 : 1;
      }

      const result = await reviveSphViaTalent({
        partition: target.partition,
        accountId: target.accountId,
        phone: target.phone,
        force: options.force === true,
      });
      if (result.ok) {
        const now = Date.now();
        const previous = patchAccountStatus(target.accountId, {
          loggedIn: true,
          networkWarning: false,
          notification: null,
          lastCheckAt: now,
          lastOkAt: now,
          firstConfirmedAt: now,
          issuedAt: now,
          revivedAt: now,
        });
        const state = previous.accounts && previous.accounts[target.accountId];
        patchAccountStatus(target.accountId, {
          revivedCount: (Number(state && state.revivedCount) || 0) + 1,
          bridge: { lastAttemptAt: now, result: 'ok', ms: result.ms, consecutiveFailures: 0 },
        });
      }
      console.log(
        JSON.stringify({
          ok: Boolean(result.ok),
          action: 'revive',
          label: target.label,
          partition: target.partition,
          result: result.result,
          ms: result.ms,
          finder: result.finder || null,
          codeLen: result.codeLen ?? null,
          errCode: result.errCode ?? null,
        })
      );
      return result.ok ? 0 : 1;
    }

    const status = await getSessionStatus({
      ...options,
      localOnly: process.env.ZEN_FLOWCAST_KEEPALIVE_LOCAL_ONLY === '1',
    });
    console.log(JSON.stringify(status));
    return status.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}
