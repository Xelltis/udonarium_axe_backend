import { Hono } from 'hono';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import { MAX_SPEECH_BODY_BYTES, SPEECH_ENDED_AT } from '../../../../contracts/protocol.js';
import { MAX_VOICE_BODY_BYTES, refusal } from '../../voice/proxy.js';
import type { VoiceAnswer, VoiceRoute } from '../../voice/proxy.js';
import { endedAtOf, speechMsOf, textOf as heardOf } from '../../voice/speech.js';
import type { ServerEnv } from '../backend.js';
import { voiceClaimsOf } from '../request.js';

/** A room's key: a 128-bit random number written in lowercase hex. */
const ROOM_KEY = /^[0-9a-f]{32}$/;

/** A session id as the SFU gives them. It goes in the SFU's path, so nothing else is let through. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

type VoiceContext = Context<ServerEnv>;

const answer = (c: VoiceContext, { status, body }: VoiceAnswer) => c.json(body, status as ContentfulStatusCode);

/**
 * The body of a request, read only up to max bytes whether or not it says how long it is. Null when it
 * runs past that.
 */
const bytesOf = async (request: Request, max: number): Promise<Uint8Array | null> => {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
};

/** What a voice route checks first: the room key, that the call is carried, and the voice token. */
const callerOf = (c: VoiceContext): { roomKey: string; peerId: string; userId: string } | VoiceAnswer => {
  const { config } = c.var;
  const roomKey = c.req.param('roomKey') as string;
  if (!ROOM_KEY.test(roomKey)) return refusal('invalid-id');
  if (!config.voice || !config.login) return refusal('voice-unavailable');
  const claims = voiceClaimsOf(c, config.login, roomKey);
  if (!claims) return refusal('voice-token-required');
  return { roomKey, peerId: claims.peer, userId: claims.uid };
};

/**
 * A voice route: checks the voice token and the request, then has the room answer it. The JSON is
 * read whatever its Content-Type, as partytracks sends it as text.
 */
const route =
  (name: VoiceRoute) =>
  async (c: VoiceContext): Promise<Response> => {
    const { backend } = c.var;
    const caller = callerOf(c);
    if ('status' in caller) return answer(c, caller);
    const sessionId = c.req.param('sessionId');
    if (sessionId !== undefined && !SESSION_ID.test(sessionId)) return answer(c, refusal('invalid-request'));
    if (!(await backend.limit(c.req.raw, 'read'))) return answer(c, refusal('rate-limited'));
    const bytes = await bytesOf(c.req.raw, MAX_VOICE_BODY_BYTES);
    if (bytes === null) return answer(c, refusal('invalid-request'));
    const text = new TextDecoder().decode(bytes);
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      return answer(c, refusal('invalid-request'));
    }
    return answer(
      c,
      await backend.rooms.voice(caller.roomKey, {
        route: name,
        peerId: caller.peerId,
        userId: caller.userId,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(body === undefined ? {} : { body }),
      })
    );
  };

/**
 * A clip of a seat's speech for the room's transcription (SPEECH_PATH): checked, let in by the room,
 * heard by Whisper, and written by the room as the seat's line.
 */
const speech = async (c: VoiceContext): Promise<Response> => {
  const { backend, config } = c.var;
  const caller = callerOf(c);
  if ('status' in caller) return answer(c, caller);
  if (!(await backend.limit(c.req.raw, 'read'))) return answer(c, refusal('rate-limited'));
  // What the operator allows, as this instance read it with the bans a short while ago: it reads
  // nothing for it. A room that has heard it stopped has turned its transcription off already.
  const allowed = (await backend.moderation.current()).voice;
  if (!config.transcription || !allowed.call || !allowed.transcription) {
    return answer(c, refusal('transcription-unavailable'));
  }
  const cameAt = Date.now();
  const wav = await bytesOf(c.req.raw, MAX_SPEECH_BODY_BYTES);
  const ms = wav && speechMsOf(wav);
  if (!wav || !ms) return answer(c, refusal('invalid-audio'));
  const { roomKey, peerId, userId } = caller;
  const admitted = await backend.rooms.admitSpeech(roomKey, { peerId, userId, ms }, config.transcription.minutesPerDay);
  if ('refused' in admitted) return answer(c, refusal(admitted.refused));
  let text: string | null;
  try {
    text = heardOf(await backend.hear(wav, admitted.language));
  } catch (err) {
    console.error('Hearing speech failed:', err);
    await backend.rooms.speechFailed(roomKey);
    return answer(c, refusal('transcription-failed'));
  }
  const endedAt = endedAtOf(c.req.query(SPEECH_ENDED_AT), cameAt);
  await backend.rooms.speechHeard(roomKey, { peerId, text, endedAt, last: admitted.last });
  return c.body(null, 204);
};

/**
 * The room's voice routes, under /v1/rooms/:roomKey/voice (VOICE_PATH): the Realtime SFU's routes for
 * the call, and the route the transcription's clips come to (SPEECH_PATH). They take the voice token
 * in Authorization: Bearer.
 */
export const voiceRoutes = new Hono<ServerEnv>();

voiceRoutes.post('/sessions/new', route('sessions/new'));
voiceRoutes.post('/sessions/:sessionId/tracks/new', route('tracks/new'));
voiceRoutes.put('/sessions/:sessionId/renegotiate', route('renegotiate'));
voiceRoutes.put('/sessions/:sessionId/tracks/update', route('tracks/update'));
voiceRoutes.put('/sessions/:sessionId/tracks/close', route('tracks/close'));
voiceRoutes.get('/generate-ice-servers', route('ice'));
voiceRoutes.post('/speech', speech);
voiceRoutes.all('*', (c) => answer(c, refusal('not-found')));
