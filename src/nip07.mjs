import { waitNostr } from 'nip07-awaiter';

const NIP07_WAIT_MS = 3125;

let extensionCheck = null;

/**
 * Resolves to whether a Nostr browser extension (NIP-07) is present.
 * Extensions inject `window.nostr` after the page starts, so the first call
 * waits for it, once for everything on the page. One that shows up after that
 * wait is found by the next call.
 */
export async function hasExtension() {
  extensionCheck ??= waitNostr(NIP07_WAIT_MS).then(Boolean, () => false);
  return await extensionCheck || Boolean(window.nostr);
}
