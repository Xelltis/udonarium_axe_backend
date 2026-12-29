import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIPv6 } from 'node:net';

import type { PushPost } from '../core/push/web-push.js';

// Sending to a browser's push service, whose address a seat of the room named. A Function can reach the
// network it runs on, so a name that leads to an address of that network, or to the instance itself, is
// not connected to. It is checked as the connection is made, on the very address connected to, so that a
// name cannot lead elsewhere after it was checked.

/** The addresses that are not of the public internet (the IANA special-purpose registries, and multicast). */
const INSIDE = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  INSIDE.addSubnet(address, prefix, 'ipv4');
}
/** The only IPv6 addresses given out on the public internet, and those among them that lead elsewhere. */
const GLOBAL = new BlockList();
GLOBAL.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  INSIDE.addSubnet(address, prefix, 'ipv6');
}

/** Whether an address is one of the public internet. */
export const isPublicAddress = (address: string): boolean =>
  isIPv6(address) ? GLOBAL.check(address, 'ipv6') && !INSIDE.check(address, 'ipv6') : !INSIDE.check(address, 'ipv4');

type Resolved = (err: Error | null, address: string | LookupAddress[], family?: number) => void;

/** Looks a name up as Node does, and fails when any address it leads to is not of the public internet. */
export const publicLookup =
  (lookup: typeof dnsLookup = dnsLookup) =>
  (host: string, options: LookupOptions, done: Resolved): void => {
    lookup(host, { ...options, all: true }, (err, addresses) => {
      if (err) return done(err, []);
      if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
        return done(new Error('Not an address of the public internet'), []);
      }
      if (options.all) return done(null, addresses);
      done(null, addresses[0].address, addresses[0].family);
    });
  };

/** How long a push service may take to answer (milliseconds). */
const ANSWER_MS = 10_000;

/** Sends to a push service, and gives the status it answers with. A redirect is not followed. */
export const postPush =
  (request: typeof httpsRequest = httpsRequest, lookup = publicLookup()): PushPost =>
  (endpoint, { method, headers, body }) =>
    new Promise((resolve, reject) => {
      const sending = request(
        endpoint,
        {
          method,
          headers: { ...headers, 'Content-Length': body.byteLength },
          lookup: lookup as never,
          signal: AbortSignal.timeout(ANSWER_MS),
        },
        (response) => {
          response.resume();
          resolve({ status: response.statusCode as number });
        }
      );
      sending.on('error', reject);
      sending.end(body);
    });
