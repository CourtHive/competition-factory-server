require('dotenv').config();

module.exports = {
  apps: [
    {
      env: { NODE_ENV: process.env.NODE_ENV || 'production' },
      script: 'build/src/main.js',
      name: 'Factory-Server',
      watch: false,
    },
    {
      name: 'Score-Relay',
      script: 'score-relay/dist/server.js',
      watch: false,
      env: {
        NODE_ENV: 'production',
        RELAY_PORT: process.env.RELAY_PORT || '8384',
        CORS_ORIGIN: process.env.CORS_ORIGIN || '*',
        STALE_MATCH_HOURS: process.env.STALE_MATCH_HOURS || '6',
        PRUNE_INTERVAL_MINUTES: process.env.PRUNE_INTERVAL_MINUTES || '30',
        FACTORY_SERVER_URL: process.env.FACTORY_SERVER_URL || 'http://localhost:8383',
        PERSIST_SCORES: process.env.PERSIST_SCORES || 'true',
        PROJECTION_API_KEY: process.env.PROJECTION_API_KEY || '',
        VIDEO_BOARD_UDP_TARGET: process.env.VIDEO_BOARD_UDP_TARGET || '',
        // Durable point-by-point + runtime-envelope store (courthive-query). The
        // relay persists per-point and materializes promoted crowd sessions here.
        // Also present in shared/.env; explicit here so it survives promotes.
        POINT_HISTORY_URL: process.env.POINT_HISTORY_URL || 'http://localhost:3150',
      },
    },
    {
      name: 'Audit-Worker',
      script: 'audit-worker/dist/index.js',
      watch: false,
      env: {
        NODE_ENV: 'production',
        AUDIT_WORKER_PORT: process.env.AUDIT_WORKER_PORT || '8385',
      },
    },
    {
      // Builds, off Factory-Server's event loop and outside every tournament lock: the read-model deltas mutations record
      // as intents when PROJECTION_DELTA_MODE=deferred, the snapshot spans wholesale saves request when
      // PROJECTION_SNAPSHOT_MODE=deferred (Mentat/planning/CFS_LARGE_SAVES.md §10), and public participant documents.
      name: 'Projection-Producer',
      script: 'build/src/projection-producer.main.js',
      watch: false,
      env: {
        NODE_ENV: 'production',
      },
    },
    // TMX Assistant runs from its own repo with its own ecosystem.config.cjs.
    // Managed by mentat-push-tmx-assistant.sh, NOT by this file.
  ],
};
