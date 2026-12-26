import { createHmac, timingSafeEqual } from 'node:crypto';
import { literal, number, object, optional, picklist, safeParse, string } from 'valibot';
import type { GenericSchema, InferOutput } from 'valibot';

import { PEER_ROLES } from '../../../contracts/protocol.js';

// Signed tokens (JWT, HS256). Signing and checking are both done synchronously, so that the room's
// Durable Object can check a token the moment it receives the hello (done asynchronously, messages
// on the same connection would cut in while it is checking).

/** How many seconds an access token can be used for. */
export const ACCESS_TOKEN_SECONDS = 15 * 60;
/** How many seconds an invite can be used for. */
export const INVITE_SECONDS = 30 * 24 * 60 * 60;
/** How many seconds are allowed from the start of a login until it comes back from Discord. */
export const LOGIN_STATE_SECONDS = 10 * 60;
/**
 * How many seconds a token for reading and writing the room's assets can be used for. Someone who
 * has left the room can read them for this long at most.
 * While someone is in the room, the room server hands out a new one before it runs out.
 */
export const ASSET_TOKEN_SECONDS = 15 * 60;
/**
 * How many seconds a key to the room's voice routes can be used for. It is handed out with the asset
 * token, and handed out again with it.
 */
export const VOICE_TOKEN_SECONDS = ASSET_TOKEN_SECONDS;
/** For an upload straight to the store, how many seconds are allowed from the upload until it is reported. */
export const UPLOAD_TICKET_SECONDS = 15 * 60;

const encoder = new TextEncoder();

export const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export const fromBase64url = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));

/**
 * The header is always the same. No other is read, so a token that changes alg to get through does
 * not get through.
 */
const HEADER = base64url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));

const nowSeconds = () => Math.floor(Date.now() / 1000);

const hmac = (body: string, secret: string): Uint8Array => createHmac('sha256', secret).update(body).digest();

/**
 * The mark an account (`discord:<ID>`) goes by among those kept out of one room, so that someone kept
 * out does not come back by deleting their account and logging in anew, under another user id. The
 * account is not kept for it, nor can it be read back from the mark, and the same account has another
 * mark in each room, so that the marks of two rooms cannot be matched. The key is made for this alone
 * from the one that signs tokens: with that changed, the marks made before match nobody.
 */
export const roomBarMark = (accountKey: string, roomKey: string, secret: string): string => {
  const key = base64url(hmac('room-bar', secret));
  return base64url(hmac(['room-bar', roomKey, accountKey].join('\n'), key));
};

/**
 * The contents for each kind (aud). The aud is checked too, so that a token of another kind is not
 * taken by mistake.
 */
const claimSchemas = {
  access: object({
    aud: literal('access'),
    sub: string(),
    uid: string(),
    name: string(),
    exp: number(),
  }),
  invite: object({
    aud: literal('invite'),
    room: string(),
    role: picklist(PEER_ROLES),
    /**
     * The user id of the GM who made it. An invite to be GM works only while that person is still
     * GM. Invites in the older form do not have it.
     */
    by: optional(string()),
    exp: number(),
  }),
  login: object({
    aud: literal('login'),
    redirect: string(),
    challenge: string(),
    exp: number(),
  }),
  asset: object({
    aud: literal('asset'),
    room: string(),
    role: picklist(PEER_ROLES),
    /**
     * The seat's user id. On storing, the room is asked whether that person still has a role that
     * may store.
     */
    uid: string(),
    /**
     * The account (`discord:<ID>`) of a seat that came in logged in, so that a banned account is
     * turned away. Tokens in the older form, and those of guests, do not have it.
     */
    sub: optional(string()),
    exp: number(),
  }),
  /**
   * The key to the room's voice routes. The routes go by the seat it names, as it stands in the room
   * now (the role in it is the one it was handed out for).
   */
  voice: object({
    aud: literal('voice'),
    room: string(),
    /** The seat's peer id. */
    peer: string(),
    uid: string(),
    role: picklist(PEER_ROLES),
    exp: number(),
  }),
  /**
   * The ticket for an upload straight to the store. It is given out with the place to upload to,
   * and comes back with the word that the upload is done. The room server remembers nothing, and
   * checks from this alone who uploaded what, and where.
   */
  upload: object({
    aud: literal('upload'),
    room: string(),
    /** The asset's id (the SHA-256 of its contents). */
    id: string(),
    uid: string(),
    /** How many bytes the uploader said it would upload. */
    size: number(),
    name: string(),
    /** Where the upload waits. */
    path: string(),
    exp: number(),
  }),
  /**
   * The operator's trip to Discord and back, for the dashboard. The nonce is also set in a cookie,
   * so that the way back is taken only in the browser that set out.
   */
  'admin-login': object({
    aud: literal('admin-login'),
    nonce: string(),
    exp: number(),
  }),
  /**
   * The operator's session on the dashboard, kept in an HttpOnly cookie. After Discord alone its
   * stage is discord, which may only confirm a passkey (or register the first); after a passkey it is
   * passkey, which may do the rest.
   */
  admin: object({
    aud: literal('admin'),
    /** The Discord user id. */
    sub: string(),
    name: string(),
    /** The session's id, so that a passkey challenge is taken only in the session it was given to. */
    sid: string(),
    stage: picklist(['discord', 'passkey']),
    /** The sessions' generation when it began. Raising it ends every session. */
    epoch: number(),
    /** When Discord let the operator in (Unix seconds). No session lasts long past it. */
    start: number(),
    /** When a passkey last confirmed it was the operator (Unix seconds). 0 before any. */
    verified: number(),
    exp: number(),
  }),
  /** A challenge for a passkey, given to one session for one purpose. */
  'admin-challenge': object({
    aud: literal('admin-challenge'),
    sid: string(),
    purpose: picklist(['register', 'confirm']),
    /** The bytes the passkey signs (base64url). */
    challenge: string(),
    exp: number(),
  }),
} satisfies Record<string, GenericSchema>;

type Audience = keyof typeof claimSchemas;
export type Claims<A extends Audience> = InferOutput<(typeof claimSchemas)[A]>;

/** Signs a token. Its exp is the given number of seconds from now. */
export const signToken = <A extends Audience>(
  claims: Omit<Claims<A>, 'exp'>,
  seconds: number,
  secret: string
): string => {
  const payload = base64url(encoder.encode(JSON.stringify({ ...claims, exp: nowSeconds() + seconds })));
  const body = `${HEADER}.${payload}`;
  return `${body}.${base64url(hmac(body, secret))}`;
};

/**
 * Checks the signature, the expiry and the kind, and returns the contents. Null when any of them
 * does not match.
 * With an empty key nothing gets through. Anyone can make a signature with an empty key.
 */
export const readToken = <A extends Audience>(token: string, audience: A, secret: string): Claims<A> | null => {
  if (!secret) return null;
  const [header, payload, signature, ...rest] = token.split('.');
  if (header !== HEADER || rest.length > 0) return null;
  try {
    const expected = hmac(`${header}.${payload}`, secret);
    const given = fromBase64url(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const parsed = safeParse(claimSchemas[audience], JSON.parse(new TextDecoder().decode(fromBase64url(payload))));
    return parsed.success && parsed.output.exp > nowSeconds() ? (parsed.output as Claims<A>) : null;
  } catch {
    return null;
  }
};
