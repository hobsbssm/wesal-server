'use strict';
/* Entry point (Render startCommand: node src/boot.js).
 * Opens the HTTP port immediately with a booting placeholder, restores the
 * B2 DB snapshot under a hard timeout, then swaps in the real server.
 * If backup is configured but restore fails/times out, the server still
 * starts but fail-closed: no fresh admin setup, no snapshot overwrite. Restore completes before
 * server.js opens the SQLite DB, so a restored snapshot is never clobbered
 * by a fresh empty database. Pattern proven on NIRAV 2026-12-12. */
const http = require('node:http');
const path = require('node:path');
const { restoreIfNeeded, backupConfig, markRestoreFailed } = require('./persistence');

const PORT = parseInt(process.env.PORT || '3000', 10);
const RESTORE_TIMEOUT_MS = parseInt(process.env.RESTORE_TIMEOUT_MS || '15000', 10) || 15000;

const placeholder = http.createServer((req, res) => {
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ service: 'wesal-server', status: 'booting' }));
});
placeholder.on('error', (e) => console.error('[boot] placeholder listen error:', e.message));
placeholder.listen(PORT, () => console.log(`[boot] port :${PORT} open, restoring database snapshot if needed…`));

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => { const t = setTimeout(() => resolve('timeout'), ms); t.unref(); }),
  ]);
}

(async () => {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  try {
    const r = await withTimeout(
      Promise.resolve().then(() => restoreIfNeeded(dataDir)).catch((e) => {
        console.error('[persistence] restore failed:', e.message);
        if (backupConfig()) markRestoreFailed('restore error: ' + e.message);
        return false;
      }),
      RESTORE_TIMEOUT_MS);
    if (r === 'timeout') {
      // Fail closed: a timed-out restore must not serve a fresh setup or
      // snapshot a fresh DB over the real remote copy.
      console.error(`[persistence] restore timed out after ${RESTORE_TIMEOUT_MS}ms (fail-closed)`);
      if (backupConfig()) markRestoreFailed('restore timed out');
    }
  } catch (e) {
    console.error('[persistence] restore failed:', e.message);
    if (backupConfig()) markRestoreFailed('restore error: ' + e.message);
  }
  await new Promise((resolve) => {
    if (!placeholder.listening) return resolve();
    placeholder.close(() => resolve());
    if (placeholder.closeAllConnections) placeholder.closeAllConnections();
    setTimeout(resolve, 2000).unref();
  });
  try {
    require('./server.js').start(PORT);
  } catch (e) {
    console.error('[boot] failed to start server:', e && e.stack || e);
    if (!placeholder.listening) placeholder.listen(PORT);
  }
})();
