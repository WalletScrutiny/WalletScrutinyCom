/**
 * Whether any relay took the event, from the settled `pool.publish`
 * promises. nostr-tools before 2.25 resolves, not rejects, the publish to a
 * relay it cannot connect to ("connection failure: …"), so a fulfilled
 * publish alone would count an event as sent that reached no relay (#1039,
 * #1052). 2.25.1 rejects it instead; this check holds for both.
 *
 * No imports on purpose: dep_rebuilder and scripts/ use it too.
 * external/ws_notifications is deployed alone and keeps its own copy.
 */
export function relayAccepted(results) {
  return results.some(r => r.status === 'fulfilled' && !String(r.value).startsWith('connection failure'));
}

