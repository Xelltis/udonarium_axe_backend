import { parseAddress } from '../moderation/address.js';

/** Names that are only ever of the network the room server itself is on. */
const INSIDE = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/;

/**
 * Whether a push service may be at that address. A seat names it, and the room server sends requests to
 * it, so it is held to what a browser's push service looks like: https on its usual port, at a name of the
 * public internet, not an IP address, and without a user name. What the name resolves to is for the room
 * server that can tell to check as it connects.
 */
export const isPushEndpoint = (endpoint: string): boolean => {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/\.$/, '');
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    host.includes('.') &&
    parseAddress(host) === null &&
    !INSIDE.test(host)
  );
};
