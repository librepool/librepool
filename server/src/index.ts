import './env.js';
import { createApp } from './app.js';
import { initDb, getDb } from './db/index.js';
import { startHealthChecker, stopHealthChecker, checkAllKeys } from './services/health.js';
import { restoreProxySettings, flushProxyCache } from './lib/proxy.js';
import { startWakeDetect, stopWakeDetect } from './lib/wake-detect.js';
import { startCatalogSync, stopCatalogSync } from './services/catalog-sync.js';
import { startCooldownProbe, stopCooldownProbe } from './services/cooldown-probe.js';
import { startModelProbe, stopModelProbe } from './services/model-probe.js';
import { startCustomModelSync } from './services/custom-model-sync.js';
import { startBuiltinModelDiscovery } from './services/builtin-model-discovery.js';
import { installProcessSafetyNet } from './lib/process-safety-net.js';
import { NodeScheduler } from './lib/scheduler.js';
import { loadConfig, parseListenPort } from './lib/config.js';
import { applyDeclarativeConfigFromEnv } from './services/declarative-config.js';
import { restoreDbBackupIfNeeded, startDbBackupPump } from './lib/db-backup.js';
import { startBackupScheduler } from './services/backups.js';
import { startRetentionSweep } from './services/request-retention.js';
import { startRoundRobinSweep } from './services/round-robin-sweep.js';
import { userCount } from './services/auth.js';
import { generateSetupCode } from './lib/setup-code.js';
import { warnOnEnvDrift } from './lib/env-drift.js';
import { warnOnRoutingOverrideDrift } from './services/model-weight-overrides.js';
import { installLogRedaction } from './lib/log-redaction.js';
import { cleanupExpiredCooldowns } from './services/ratelimit.js';
import { loadCacheFromDb } from './services/cache.js';
import { installGracefulShutdown } from './lib/graceful-shutdown.js';

// Before any other statement runs, so no provider key can reach stdout — users
// paste server output into bug reports. Module scope, not inside main(), so it
// is active for the whole process lifetime including startup logging.
installLogRedaction();

async function main() {
  const config = loadConfig();
  const { port: rawPort, host: HOST } = config;
  let PORT: number;
  try {
    PORT = parseListenPort(rawPort, 3001, 'PORT');
  } catch (err: any) {
    console.error(`[server] ${err?.message ?? err}`);
    process.exit(1);
  }
  warnOnEnvDrift();

  // Install first so a late provider socket reset (undici HTTP/2 error with no
  // listener) can't take the proxy down. Genuine bugs still exit 1.
  installProcessSafetyNet();

  const scheduler = new NodeScheduler();

  if (config.dbPath) {
    await restoreDbBackupIfNeeded(config.dbPath);
  } else {
    await restoreDbBackupIfNeeded();
  }
  initDb(config.dbPath ?? undefined);
  applyDeclarativeConfigFromEnv();
  // After initDb: the unknown-model half of this check reads the catalog.
  warnOnRoutingOverrideDrift();

  // Reload the persisted response cache into the in-memory LRU so entries
  // survive a restart (the daily quota-reset re-run pattern). Best-effort:
  // a DB failure leaves the cache empty (memory-only), exactly as before.
  loadCacheFromDb();

  // Cooldowns persist across restarts on purpose, but their expiry is collected
  // lazily (isOnCooldown, per model+key). Rows for routes nothing asks about
  // again — retired models, deleted keys, a shutdown taken while everything was
  // benched — would otherwise stay in the table forever and weigh down every
  // cooldown rollup. One sweep at boot, while the DB is quiet.
  const expiredCooldowns = cleanupExpiredCooldowns();
  if (expiredCooldowns > 0) {
    console.log(`[ratelimit] cleared ${expiredCooldowns} expired cooldown${expiredCooldowns === 1 ? '' : 's'}`);
  }

  // First-run hardening: when the dashboard is still unclaimed, mint a one-time
  // setup code and log it. A loopback browser can finish setup without it; a
  // remote caller must supply it (see routes/auth.ts). Regenerated each boot.
  if (userCount() === 0) {
    generateSetupCode();
  }

  // Load the persisted proxy settings from the DB (env var wins if set).
  // Must happen after initDb so the settings table is ready.
  restoreProxySettings();

  const app = createApp(config);
  // Handles returned by schedulers that don't expose a module-level stop().
  const jobStops: Array<() => void> = [];
  let shuttingDown = false;

  // Express 5 calls this when listening fails too, with the error. The 'error'
  // handler below deals with that, so nothing here may run.
  const onReady = (host: string) => (error?: Error) => {
    if (error) return;
    // A signal received before the listen callback must not let this callback
    // arm background timers after shutdown has already stopped them.
    if (shuttingDown) return;
    const display = host.includes(':') ? `[${host}]` : host;
    console.log(`Server running on http://${display}:${PORT}`);
    console.log(`Proxy endpoint: http://${display}:${PORT}/v1/chat/completions`);
    startHealthChecker(scheduler);
    startCatalogSync(scheduler);
    startCooldownProbe(scheduler);
    startModelProbe(scheduler);
    const pushStop = (stop: (() => void) | null) => { if (stop) jobStops.push(stop); };
    pushStop(startDbBackupPump(getDb(), scheduler, config.dbPath ?? undefined));
    pushStop(startBackupScheduler(scheduler));
    pushStop(startCustomModelSync(getDb(), scheduler));
    pushStop(startBuiltinModelDiscovery(getDb(), scheduler));
    // Log and analytics retention also runs on a timer, not only after a
    // logged request, so an idle server still prunes (server_logs, quota
    // observations and the other bounded logs).
    pushStop(startRetentionSweep(scheduler));
    // Drop round-robin cursors owned by model rows deleted outside the
    // cleanup paths (#1235).
    pushStop(startRoundRobinSweep(scheduler));

    // Post-sleep recovery: while the host was suspended (laptop lid, VM
    // pause) timers and keep-alive sockets froze, so the first requests after
    // wake used to hit dead pooled connections and pre-sleep key statuses
    // until the 5-minute health cycle caught up. On a detected wake (>30s
    // wall-clock drift, or SIGCONT/SIGUSR1/2), drop the proxy dispatcher's
    // pooled sockets and re-probe every key immediately.
    startWakeDetect({
      async onWake(event) {
        const idle = Math.round(event.idleMs / 1000);
        console.log(`[wake] resumed after ~${idle}s (${event.reason}${event.signal ? `:${event.signal}` : ''}) — flushing stale sockets, re-probing keys`);
        flushProxyCache();
        try {
          // Forced: every status predates the sleep, so the recency skip and
          // provider spacing of a scheduled pass would only delay the picture.
          await checkAllKeys({ force: true });
        } catch (err: any) {
          console.error(`[wake] post-wake key re-probe failed: ${err?.message ?? err}`);
        }
      },
    });
  };

  // Keep idle sockets open LONGER than any fronting reverse proxy keeps them
  // in its pool. Node's default keepAliveTimeout is 5s while Caddy (and nginx)
  // reuse idle upstream connections for 30-60s, so the proxy periodically
  // writes a request into a socket this server just closed and surfaces it to
  // the user as a 502 "connection reset by peer". 75s clears both defaults;
  // headersTimeout must stay above keepAliveTimeout or Node times the
  // keep-alive socket out while the next request's headers are in flight.
  const tuneKeepAlive = (s: ReturnType<typeof app.listen>) => {
    s.keepAliveTimeout = 75_000;
    s.headersTimeout = 76_000;
  };

  const server = app.listen(PORT, HOST, onReady(HOST));
  tuneKeepAlive(server);
  const servers = [server];
  installGracefulShutdown({
    servers: () => servers.filter(s => s.listening),
    beforeCloseDb: () => {
      shuttingDown = true;
      scheduler.stop();
      stopHealthChecker();
      stopCatalogSync();
      stopCooldownProbe();
      stopModelProbe();
      stopWakeDetect();
      for (const stop of jobStops.splice(0)) stop();
    },
    closeDb: () => getDb().close?.(),
  });
  const failToStart = (err: NodeJS.ErrnoException) => {
    console.error('\n[server] Failed to start:\n  ' + (err?.message ?? err) + '\n');
    process.exit(1);
  };
  server.on('error', (err: NodeJS.ErrnoException) => {
    // The default '::' bind fails where IPv6 is disabled (kernel
    // ipv6.disable=1 and the like) — retry IPv4-only rather than dying.
    // Anything else (EADDRINUSE, an explicit HOST that can't bind) keeps the
    // fail-fast posture documented in main().catch below.
    if (!process.env.HOST && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
      console.warn('[server] IPv6 unavailable on this host — falling back to 0.0.0.0 (IPv4-only)');
      const fallback = app.listen(PORT, '0.0.0.0', onReady('0.0.0.0'));
      tuneKeepAlive(fallback);
      servers.push(fallback);
      // Express 5 also hands a failed listen to the listen callback, but
      // onReady ignores that error; without this handler a failed fallback
      // bind is silent and the process exits 0 (#139).
      fallback.on('error', failToStart);
      return;
    }
    failToStart(err);
  });
}

main().catch((err) => {
  // A boot failure (e.g. a missing production ENCRYPTION_KEY) must exit
  // non-zero rather than leaving a half-initialized process that never starts
  // listening — that silent state is what surfaces in the client as
  // "Can't reach the server".
  console.error('\n[server] Failed to start:\n  ' + (err?.message ?? err) + '\n');
  process.exit(1);
});
