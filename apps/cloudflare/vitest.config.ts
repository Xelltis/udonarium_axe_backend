import { createECDH } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Keeps wrangler to its warnings and errors, so that the tests' output holds only the tests. At its
// default level it says each time that it read .dev.vars, the secrets for npm run dev (the
// bindings below stand in for them).
process.env.WRANGLER_LOG ??= 'warn';

// The plugin reads .dev.vars as wrangler dev does, so a setting written there for npm run dev would
// reach the tests as well (a TURN key would add TURN to the ICE servers). Every setting
// .dev.vars.example names is left empty, which is the same as not set, unless the bindings below give it.
const unset = Object.fromEntries(
  [
    ...readFileSync(join(dirname(fileURLToPath(import.meta.url)), '.dev.vars.example'), 'utf8').matchAll(
      /^#?\s*([A-Z][A-Z0-9_]*)=/gm
    ),
  ].map(([, name]) => [name, ''])
);

/** Keys to send notices with, made up for this run. Node leaves out the zero bytes a private key may begin with. */
const pair = createECDH('prime256v1');
const vapid = {
  VAPID_PUBLIC_KEY: pair.generateKeys().toString('base64url'),
  VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32), pair.getPrivateKey()])
    .subarray(-32)
    .toString('base64url'),
  VAPID_SUBJECT: 'mailto:operator@backend.example',
};

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // Workers AI is only ever reached through a binding to Cloudflare, which the tests never call
      // (TRANSCRIPTION_MODEL_URL stands in for it), so no remote session is opened for it.
      remoteBindings: false,
      miniflare: {
        bindings: {
          ...unset,
          ACCESS_CONTROL_ALLOW_ORIGIN: 'https://app.example,http://localhost:4200',
          DISCORD_CLIENT_ID: 'test-client',
          DISCORD_CLIENT_SECRET: 'test-client-secret',
          SESSION_SECRET: 'test-session-secret-0123456789abcdef',
          ADMIN_DISCORD_IDS: '100000000000000001',
          // The voice call goes to a fake SFU and a fake model, which the tests answer for.
          REALTIME_SFU_APP_ID: 'test-app',
          REALTIME_SFU_APP_SECRET: 'test-app-secret',
          REALTIME_API_URL: 'https://sfu.test/v1',
          TRANSCRIPTION_MODEL_URL: 'https://model.test/whisper',
          TRANSCRIPTION_MINUTES_PER_DAY: '240',
          // The files share one room list, so there is a place for every room their tests keep.
          KEPT_ROOM_DAYS: '30',
          KEPT_ROOM_LIMIT: '1000',
          ...vapid,
        },
        // The tests use smaller limits, to see a 429 within a few requests.
        ratelimits: {
          UPLOAD_LIMITER: { namespace_id: '1001', simple: { limit: 5, period: 60 } },
          READ_LIMITER: { namespace_id: '1002', simple: { limit: 5, period: 60 } },
          ROOM_LIMITER: { namespace_id: '1003', simple: { limit: 5, period: 60 } },
          AUTH_LIMITER: { namespace_id: '1004', simple: { limit: 5, period: 60 } },
        },
      },
    }),
  ],
  test: {
    // The test files of a worker share their modules and their storage, which Vitest's performance
    // guide gives as the faster set-up for tests that do not rely on a clean state. The tests keep
    // to keys of their own, and spies are put back before each test.
    isolate: false,
    restoreMocks: true,
    include: ['test/**/*.test.ts'],
    coverage: {
      // V8 coverage cannot be taken inside workerd, so istanbul is used.
      provider: 'istanbul',
      reporter: ['text', 'lcovonly'],
      include: ['src/**/*.ts', 'contracts/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/**/*.generated.ts', 'src/http/context.ts'],
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100,
      },
    },
  },
});
