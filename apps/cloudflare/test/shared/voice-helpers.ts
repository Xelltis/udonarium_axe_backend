import { vi } from 'vitest';

import { VOICE_TOKEN_SECONDS, signToken } from '../../src/core/auth/tokens.js';
import { SyncEvent } from '../../contracts/protocol.js';
import type { PeerRole, ServerMessage } from '../../contracts/protocol.js';
import { harness } from '../harness.js';
import { BACKEND, callApi } from './auth-helpers.js';
import { ORIGIN, SESSION_SECRET, freshIp, jsonOf } from './helpers.js';
import { chatTabList, createRoom, join, listedTabOf } from './room-helpers.js';
import type { Client } from './room-helpers.js';

/** Where the room server under test finds the SFU (REALTIME_API_URL). */
export const SFU = 'https://sfu.test/v1';

/** What the room server asked the SFU. */
export interface SfuRequest {
  method: string;
  /** The path below the API's base, such as apps/test-app/sessions/new. */
  path: string;
  body: unknown;
  authorization: string | null;
}

/** An answer in place of the SFU's. A number fails with that status; a string is sent as it is. */
export type SfuReply = object | number | string;

/** The answers the fake SFU gives by default, made up from what was asked. */
const defaultReply = (path: string, body: Record<string, unknown> | undefined, count: number): SfuReply => {
  if (path.endsWith('/sessions/new')) return { sessionId: `session${count}` };
  if (path.endsWith('/tracks/new')) {
    const tracks = (body?.tracks ?? []) as Record<string, unknown>[];
    return {
      requiresImmediateRenegotiation: false,
      tracks: tracks.map((track, i) => ({
        mid: track.mid ?? String(i),
        trackName: track.trackName ?? `track${count}-${i}`,
      })),
    };
  }
  if (path.startsWith('turn/keys/')) {
    return {
      iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turn:t'], username: 'u', credential: 'c' }],
    };
  }
  return { tracks: [] };
};

/** What the room server asked Whisper to hear, as it asked. */
export interface WhisperRequest {
  audio: string;
  language: string;
  authorization: string | null;
}

/**
 * Whisper's answer to a clip: what it heard ({ text }, its default being the clip's language), or
 * a number to fail with that status.
 */
export type WhisperReply = object | number;

/**
 * Answers in place of the Realtime SFU and Whisper (and, past them, anything else asked is turned
 * away). reply gives an answer of its own for a request to the SFU, and hear one for Whisper, or
 * undefined for the default one. Returns what was asked.
 */
export const fakeSfu = (
  reply: (request: SfuRequest) => SfuReply | undefined = () => undefined,
  hear: (request: WhisperRequest) => WhisperReply | undefined | Promise<WhisperReply | undefined> = () => undefined
) => {
  const seen: SfuRequest[] = [];
  const heard: WhisperRequest[] = [];
  let count = 0;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    if (request.url === harness.whisper.url) {
      const input = (await request.json()) as { audio: string; language: string };
      const asked = {
        audio: input.audio,
        language: input.language,
        authorization: request.headers.get('Authorization'),
      };
      heard.push(asked);
      const answer = (await hear(asked)) ?? { text: `heard in ${asked.language}` };
      if (typeof answer === 'number') return Response.json({ errors: [{ message: 'failed' }] }, { status: answer });
      return Response.json(harness.whisper.body(answer));
    }
    if (!request.url.startsWith(`${SFU}/`)) throw new Error(`unexpected fetch: ${request.url}`);
    const text = await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    const asked = {
      method: request.method,
      path: request.url.slice(SFU.length + 1),
      body,
      authorization: request.headers.get('Authorization'),
    };
    seen.push(asked);
    const answer = reply(asked) ?? defaultReply(asked.path, body, ++count);
    if (typeof answer === 'number') return Response.json({ errorCode: 'failed' }, { status: answer });
    if (typeof answer === 'string') return new Response(answer);
    return Response.json(answer);
  });
  return { seen, heard, spy };
};

/**
 * Sends a clip of speech to the room's transcription (SPEECH_PATH), with the speech's end when one is
 * given.
 */
export const sendSpeech = (
  roomKey: string,
  token: string | null,
  wav: Uint8Array<ArrayBuffer>,
  { endedAt, ip = freshIp() }: { endedAt?: number | string; ip?: string } = {}
) =>
  harness.fetch(
    new Request(`${BACKEND}/v1/rooms/${roomKey}/voice/speech${endedAt === undefined ? '' : `?endedAt=${endedAt}`}`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'CF-Connecting-IP': ip,
        'X-Forwarded-For': ip,
        'Content-Type': 'audio/wav',
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      body: wav,
    })
  );

/** A voice token for a seat, as the room server hands one out. uid is the person it is given to. */
export const voiceTokenFor = (
  roomKey: string,
  peerId: string,
  {
    role = 'pl',
    seconds = VOICE_TOKEN_SECONDS,
    uid = `user-${peerId}`,
  }: { role?: PeerRole; seconds?: number; uid?: string } = {}
) => signToken<'voice'>({ aud: 'voice', room: roomKey, peer: peerId, uid, role }, seconds, SESSION_SECRET);

/** Calls a voice route as partytracks does: the JSON sent as text. */
export const callVoice = (
  roomKey: string,
  path: string,
  token: string | null,
  init: { method?: string; body?: unknown } = {}
) =>
  callApi(`/v1/rooms/${roomKey}/voice/${path}`, {
    method: init.method ?? 'POST',
    ...(token === null ? {} : { token }),
    ...(init.body === undefined ? {} : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }),
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
  });

/** A track to push, as partytracks asks for it. */
export const localTrack = (mid = '0') => ({ location: 'local', mid, trackName: `name-${mid}` });

/** A track to pull from a session. */
export const remoteTrack = (sessionId: string, trackName = 'name-0') => ({ location: 'remote', sessionId, trackName });

/** The form of a WAV file's samples, as its fmt chunk says it. */
export interface WavForm {
  format?: number;
  channels?: number;
  rate?: number;
  bits?: number;
}

/**
 * A WAV file of ms of silence, by default of the form the transcription takes (PCM, mono, 16 kHz,
 * 16-bit). chunks go between fmt and data.
 */
export const wavOf = (
  ms: number,
  { format = 1, channels = 1, rate = 16_000, bits = 16 }: WavForm = {},
  chunks: Uint8Array<ArrayBuffer>[] = []
): Uint8Array<ArrayBuffer> => {
  const data = Math.round((ms * rate * channels * (bits / 8)) / 1000);
  const extra = chunks.reduce((size, chunk) => size + chunk.byteLength, 0);
  const wav = new Uint8Array(44 + extra + data);
  const view = new DataView(wav.buffer);
  const text = (at: number, value: string) => [...value].forEach((char, i) => (wav[at + i] = char.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, wav.byteLength - 8, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, (rate * channels * bits) / 8, true);
  view.setUint16(32, (channels * bits) / 8, true);
  view.setUint16(34, bits, true);
  let at = 36;
  for (const chunk of chunks) {
    wav.set(chunk, at);
    at += chunk.byteLength;
  }
  text(at, 'data');
  view.setUint32(at + 4, data, true);
  return wav;
};

/** A chunk of a WAV file: its id and a body of size bytes, padded to an even length. */
export const chunkOf = (id: string, size: number): Uint8Array<ArrayBuffer> => {
  const chunk = new Uint8Array(8 + size + (size % 2));
  [...id].forEach((char, i) => (chunk[i] = char.charCodeAt(0)));
  new DataView(chunk.buffer).setUint32(4, size, true);
  return chunk;
};

/** Makes a session and pushes a microphone on it. Returns the session and the track's name. */
export const pushMicrophone = async (roomKey: string, token: string) => {
  const made = await callVoice(roomKey, 'sessions/new', token);
  const sessionId = (await jsonOf<{ sessionId: string }>(made)).sessionId;
  const pushed = await callVoice(roomKey, `sessions/${sessionId}/tracks/new`, token, {
    body: { tracks: [localTrack()] },
  });
  const trackName = (await jsonOf<{ tracks: { trackName: string }[] }>(pushed)).tracks[0]?.trackName as string;
  return { sessionId, trackName };
};

/** Reads what arrives until a message of that type comes that accept takes. */
export const until = async <T extends ServerMessage['type']>(
  client: Client,
  type: T,
  accept: (message: Extract<ServerMessage, { type: T }>) => boolean = () => true
): Promise<Extract<ServerMessage, { type: T }>> => {
  for (;;) {
    const { message } = await client.nextRaw();
    if (typeof message !== 'string' && message.type === type) {
      const found = message as Extract<ServerMessage, { type: T }>;
      if (accept(found)) return found;
    }
  }
};

/** A chat line as it arrives: what was said and its attributes. */
export interface Line {
  parentIdentifier: string;
  value: string;
  attributes: Record<string, unknown>;
}

/** Reads the chat lines that arrive until count of them have. */
export const linesOf = async (client: Client, count: number): Promise<Line[]> => {
  const lines: Line[] = [];
  while (lines.length < count) {
    const { events } = await until(client, 'data');
    for (const { data } of events) {
      const { aliasName, syncData } = data as { aliasName?: string; syncData?: Line };
      if (aliasName === 'chat' && syncData) lines.push(syncData);
    }
  }
  return lines;
};

/** Reads what arrives until the room server says it turned the transcription off by itself. */
export const stoppedOf = (client: Client) => until(client, 'transcription', (message) => message.stopped !== undefined);

/**
 * A room with a GM, a player and a guest who has not logged in, each with its voice token, and the
 * tab voice; the GM turns the transcription on.
 */
export const transcribing = async () => {
  const roomKey = await createRoom({}, 'gm');
  const gm = await join(roomKey, 'gm');
  const pl = await join(roomKey, 'pl');
  const guest = await join(roomKey, 'guest', { accessToken: null });
  gm.client.emit(
    [chatTabList(), listedTabOf('voice', { plCanView: true, guestCanView: true })].map((data) => ({
      eventName: SyncEvent.UPDATE,
      data,
    }))
  );
  gm.client.send({ type: 'transcription', on: true, tab: 'voice' });
  await until(gm.client, 'transcription');
  const tokens = {
    gm: gm.welcome.voice?.token as string,
    pl: pl.welcome.voice?.token as string,
    guest: guest.welcome.voice?.token as string,
  };
  return { roomKey, gm: gm.client, pl: pl.client, guest: guest.client, tokens };
};
