import { Hono } from 'hono';
import { env } from 'hono/adapter';
import type { MiddlewareHandler } from 'hono';

import { parseServerConfig } from '../config/server.js';
import type { VercelServerConfig } from '../config/server.js';
import { sameText } from '../core/auth/secrets.js';
import type { ServerBackend, ServerEnv } from '../core/http/backend.js';
import type { Swept } from '../server/deps.js';
import { onError } from '../core/http/errors.js';
import { adminRoutes } from '../core/http/routes/admin.js';
import { serverRoutes } from '../core/http/routes/index.js';

/** The room server's routes. Their settings and error shape are separate from the SkyWay routes'. */
export const SERVER_PATHS = [
  '/v1/rooms',
  '/v1/rooms/*',
  '/v1/auth/*',
  '/v1/account',
  '/v1/account/*',
  '/v1/login/*',
  '/v1/contact',
  '/internal/sweep',
  '/internal/notices',
  '/admin',
  '/admin/*',
];

export interface ServerAppOptions {
  /** The environment variables, or process.env when not given. */
  env?: () => Record<string, string | undefined>;
  /** The room server that fits the settings. */
  backendFor: (config: VercelServerConfig) => Promise<ServerBackend>;
  /**
   * Deletes the rooms past their time to be deleted, and the assets that failed to be deleted.
   * keyed is whether the caller showed CRON_SECRET. Returns null when it did not sweep because it
   * swept a little while ago.
   */
  sweep: (config: VercelServerConfig, keyed: boolean) => Promise<Swept | null>;
  /**
   * Tells those whose page is closed what is due in the rooms nobody is in, for a cron that comes more
   * often than the sweep. Returns in how many rooms, or null when it was done a little while ago.
   */
  tell: (config: VercelServerConfig, keyed: boolean) => Promise<number | null>;
}

type ServerAppEnv = ServerEnv & { Variables: { config: VercelServerConfig } };

/**
 * The room server's routes. Runs the same src/core routes as the Cloudflare version on a room
 * server kept in Redis and Blob. The settings are read once and then reused (they do not change
 * while the Node process lives). When they cannot be read, the next request reads them again.
 */
export const serverApp = (options: ServerAppOptions): Hono<ServerAppEnv> => {
  let cached: VercelServerConfig | undefined;
  const loader: MiddlewareHandler<ServerAppEnv> = async (c, next) => {
    cached ??= parseServerConfig(options.env ? options.env() : env(c));
    c.set('config', cached);
    c.set('backend', await options.backendFor(cached));
    await next();
  };
  const app = new Hono<ServerAppEnv>();
  app.onError(onError);
  for (const path of SERVER_PATHS) app.use(path, loader);
  app.route('/v1', serverRoutes());
  // The operator's dashboard. Only when ADMIN_DISCORD_IDS is set.
  app.route('/admin', adminRoutes());
  // What Vercel Cron calls. When CRON_SECRET is set, checks the Authorization Vercel adds. Without it
  // anyone can call, so each runs only once in a while.
  app.use('/internal/*', async (c, next) => {
    const { cronSecret } = c.get('config');
    const authorization = c.req.header('Authorization') ?? '';
    if (cronSecret && !sameText(authorization, `Bearer ${cronSecret}`)) return c.body(null, 401);
    return next();
  });
  app.get('/internal/sweep', async (c) => {
    const config = c.get('config');
    const swept = await options.sweep(config, config.cronSecret !== null);
    return swept ? c.json(swept) : c.body(null, 429);
  });
  app.get('/internal/notices', async (c) => {
    const config = c.get('config');
    const rooms = await options.tell(config, config.cronSecret !== null);
    return rooms === null ? c.body(null, 429) : c.json({ rooms });
  });
  return app;
};
