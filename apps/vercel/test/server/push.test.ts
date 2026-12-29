import type { LookupAddress } from 'node:dns';
import { EventEmitter } from 'node:events';
import type { request as httpsRequest } from 'node:https';
import { describe, expect, it, vi } from 'vitest';

import { isPublicAddress, postPush, publicLookup } from '../../src/server/push.js';

describe('an address of the public internet', () => {
  it.each(['142.250.196.106', '1.1.1.1', '2404:6800:4004:801::200a', '2606:4700::1111'])('is %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '2002:a00:1::',
  ])('is not %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

/** A lookup that leads every name to those addresses. */
const leadingTo = (addresses: LookupAddress[], err: Error | null = null) =>
  publicLookup(((_host: string, _options: unknown, done: (err: Error | null, found: LookupAddress[]) => void) =>
    done(err, addresses)) as never);

const PUBLIC = { address: '142.250.196.106', family: 4 };
const INSIDE = { address: '10.0.0.1', family: 4 };

describe('looking up a push service', () => {
  const lookUp = (lookup: ReturnType<typeof publicLookup>, all: boolean) =>
    new Promise((resolve, reject) =>
      lookup('push.example', { all }, (err, address, family) => (err ? reject(err) : resolve([address, family])))
    );

  it('gives what the name leads to, as many as were asked for', async () => {
    expect(await lookUp(leadingTo([PUBLIC]), true)).toEqual([[PUBLIC], undefined]);
    expect(await lookUp(leadingTo([PUBLIC]), false)).toEqual([PUBLIC.address, 4]);
  });

  it('fails when any of it is inside, when there is nothing, and when the lookup does', async () => {
    await expect(lookUp(leadingTo([PUBLIC, INSIDE]), true)).rejects.toThrow('public internet');
    await expect(lookUp(leadingTo([]), true)).rejects.toThrow('public internet');
    await expect(lookUp(leadingTo([], new Error('no such name')), true)).rejects.toThrow('no such name');
  });
});

describe('posting to a push service', () => {
  const request = { method: 'POST' as const, headers: { TTL: '1' }, body: new Uint8Array([1, 2, 3]) };

  it('sends the body with its length, looking the name up its own way, and gives the status', async () => {
    const sending = Object.assign(new EventEmitter(), { end: vi.fn() });
    const response = { statusCode: 201, resume: vi.fn() };
    const open = vi.fn((_url: string, _options: object, answered: (response: object) => void) => {
      queueMicrotask(() => answered(response));
      return sending;
    });
    const lookup = leadingTo([PUBLIC]);

    expect(await postPush(open as unknown as typeof httpsRequest, lookup)('https://push.example/a', request)).toEqual({
      status: 201,
    });
    expect(open.mock.calls[0].slice(0, 2)).toEqual([
      'https://push.example/a',
      { method: 'POST', headers: { TTL: '1', 'Content-Length': 3 }, lookup, signal: expect.any(AbortSignal) },
    ]);
    expect(sending.end).toHaveBeenCalledWith(request.body);
    expect(response.resume).toHaveBeenCalled();
  });

  it('does not connect to a name that leads inside', async () => {
    await expect(postPush(undefined, leadingTo([INSIDE]))('https://push.example/a', request)).rejects.toThrow(
      'public internet'
    );
  });
});
