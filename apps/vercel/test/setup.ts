import { afterAll } from 'vitest';

import { closeAll } from './cleanup.js';

// Runs before every test file. The files of a worker share their modules (the tests run without
// isolation), so what one file opened is closed when it is done, and the next file starts afresh.
// Only the small cleanup module is imported here: a module a setup file imports cannot be mocked.
afterAll(closeAll);

/**
 * Keeps the room log out of the tests' output: a room writes a line for each thing that happens in it
 * (VercelRoom.record), which buries the results. Anything else written still shows. A test that looks at
 * the log spies on console.info, over this.
 */
const isRoomLog = (line: unknown) => typeof line === 'string' && line.startsWith('{"metric":"room"');

// The files of a worker share its console, so it is wrapped only once.
const quieted = Symbol.for('udonarium-axe:room-log-quieted');
const shared = globalThis as { [quieted]?: Console };
if (shared[quieted] !== console) {
  const { info } = console;
  console.info = (...said: unknown[]) => {
    if (!isRoomLog(said[0])) info(...said);
  };
  shared[quieted] = console;
}
