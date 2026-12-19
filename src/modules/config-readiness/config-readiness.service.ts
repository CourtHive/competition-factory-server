import { COMPETITION_CLOCK_ENV, getPinnedCompetitionClock } from '../factory/engines/competitionClockConfig';
import { IMPORT_BODY_LIMIT_ENV, IMPORT_ROUTES, resolveImportBodyLimit } from '../../common/bodyParsers';
import { partialShardMutationsEnabled } from '../factory/helpers/executionQueuePartial';
import { SENTINEL_INTERVAL_ENV, sentinelConfig } from '../shard-drift/shardDriftConfig';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';

/**
 * Config readiness — runs at boot AND can be queried at any time via
 * GET /admin/config/readiness without restarting the server.
 *
 * Never blocks server start. Even a CRITICAL finding (placeholder
 * JWT_SECRET, missing DB creds) emits a loud delineated block at the
 * top of the log so the operator can choose to bounce — TMX traffic
 * keeps flowing in the meantime. The same block goes to /admin/config/
 * readiness as a structured JSON shape so deploy automation can decide.
 *
 * Add new checks by appending to `gatherChecks()`. Each check returns
 * { name, level, status, detail? } and the level controls the symbol
 * + log level. The output format is intentionally stable for
 * scripting on top of `grep`.
 */

export type CheckLevel = 'INFO' | 'WARN' | 'CRITICAL';
export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface ReadinessCheck {
  name: string;
  level: CheckLevel;
  status: CheckStatus;
  detail?: string;
}

export interface ReadinessReport {
  generatedAt: string;
  hostname: string;
  summary: { ok: number; warn: number; fail: number; total: number };
  checks: ReadinessCheck[];
}

const PLACEHOLDER_SECRET_HINTS = ['replace this', 'placeholder', 'change me', 'changeme', 'your-secret-here'];

// Letter-boundary heuristics: a placeholder must appear surrounded by
// non-letter characters (string boundaries, digits, hyphens, underscores,
// whitespace). This avoids false positives on long high-entropy secrets
// that contain a hint substring purely by chance — e.g. a random
// base64-encoded secret that happens to spell "changeme" between two
// random letters. Operators inserting placeholders always write them as
// recognizable tokens, not embedded inside random alnum entropy.
function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const PLACEHOLDER_SECRET_REGEXES = PLACEHOLDER_SECRET_HINTS.map((hint) => {
  const body = escapeRegex(hint).replace(/\s+/g, '\\s+');
  return new RegExp(`(?:^|[^A-Za-z])${body}(?:$|[^A-Za-z])`, 'i');
});

@Injectable()
export class ConfigReadinessService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConfigReadinessService.name);
  private latestReport: ReadinessReport | null = null;

  onApplicationBootstrap(): void {
    this.runAndLog('boot');
  }

  /**
   * Run all checks, log a delineated block at the appropriate level,
   * cache the report for /admin/config/readiness consumers.
   */
  runAndLog(trigger: 'boot' | 'manual' = 'manual'): ReadinessReport {
    const checks = this.gatherChecks();
    const summary = checks.reduce(
      (acc, c) => {
        if (c.status === 'ok') acc.ok += 1;
        if (c.status === 'warn') acc.warn += 1;
        if (c.status === 'fail') acc.fail += 1;
        acc.total += 1;
        return acc;
      },
      { ok: 0, warn: 0, fail: 0, total: 0 },
    );
    const report: ReadinessReport = {
      generatedAt: new Date().toISOString(),
      hostname: process.env.HOSTNAME ?? 'unknown',
      summary,
      checks,
    };
    this.latestReport = report;
    this.emitBlock(report, trigger);
    return report;
  }

  getLatestReport(): ReadinessReport | null {
    return this.latestReport;
  }

  // ── Check definitions ──

  /** A pinned clock is a demo configuration: WARN, so it is never mistaken for a live server. */
  private checkCompetitionClock(): ReadinessCheck {
    const pinnedAt = getPinnedCompetitionClock();
    if (!pinnedAt) return { name: 'competition-clock', level: 'INFO', status: 'ok', detail: 'device clock' };
    return {
      name: 'competition-clock',
      level: 'WARN',
      status: 'warn',
      detail: `factory clocks pinned at ${pinnedAt} (${COMPETITION_CLOCK_ENV}); demo process only`,
    };
  }

  private gatherChecks(): ReadinessCheck[] {
    return [
      this.checkCompetitionClock(),
      this.checkRequiredEnv('JWT_SECRET', { critical: true, suspectPlaceholder: true }),
      this.checkRequiredEnv('PERSONS_BASE_URL', {
        critical: false,
        warningWhenMissing: 'PersonsClient will use the default http://localhost:3100.',
      }),
      this.checkRequiredEnv('RELAY_SERVICE_JWT', {
        critical: false,
        warningWhenMissing:
          "score-relay persistence will be anonymous (CFS RolesGuard rejects). Mint a JWT with aud: 'score' (or 'admin') AND the SCORE role, then set this. /factory/score declares @Audience(['admin', 'score']).",
      }),
      this.checkNodeVersion(),
      this.checkImportBodyLimit(),
      this.checkShardDriftSentinel(),
    ];
  }

  /**
   * The drift sentinel (src/modules/shard-drift). Off is the default and fine while partial saves are off; with them on,
   * nothing scans for drift, so a drifted tournament keeps taking partial saves until someone looks: WARN.
   */
  private checkShardDriftSentinel(): ReadinessCheck {
    const name = 'shard-drift-sentinel';
    const { intervalMs, batch, invalid } = sentinelConfig();
    if (invalid?.length)
      return { name, level: 'WARN', status: 'warn', detail: `OFF: ${invalid.join(', ')} is not a usable setting` };
    if (intervalMs) return { name, level: 'INFO', status: 'ok', detail: `every ${intervalMs} ms, ${batch} a tick` };
    if (partialShardMutationsEnabled())
      return {
        name,
        level: 'WARN',
        status: 'warn',
        detail: `off while CFS_PARTIAL_SHARD_MUTATIONS=true: set ${SENTINEL_INTERVAL_ENV}`,
      };
    return { name, level: 'INFO', status: 'ok', detail: 'off (partial shard mutations off)' };
  }

  /** The body limit on the record-import routes (src/common/bodyParsers.ts); a value that is not a size is ignored. */
  private checkImportBodyLimit(): ReadinessCheck {
    const { limit, invalid } = resolveImportBodyLimit();
    const name = 'import-body-limit';
    if (!invalid) return { name, level: 'INFO', status: 'ok', detail: `${limit} on ${IMPORT_ROUTES.join(', ')}` };
    return {
      name,
      level: 'WARN',
      status: 'warn',
      detail: `${IMPORT_BODY_LIMIT_ENV}='${invalid}' is not a size; the app limit ${limit} is in force on the import routes`,
    };
  }

  private checkRequiredEnv(
    name: string,
    options: {
      critical?: boolean;
      suspectPlaceholder?: boolean;
      fallbackHint?: string;
      warningWhenMissing?: string;
    } = {},
  ): ReadinessCheck {
    const raw = process.env[name]?.trim();
    if (!raw) {
      return {
        name,
        level: options.critical ? 'CRITICAL' : 'WARN',
        status: options.critical ? 'fail' : 'warn',
        detail:
          options.warningWhenMissing ??
          (options.fallbackHint
            ? `unset — ${options.fallbackHint} take over`
            : 'unset (using built-in default if any)'),
      };
    }
    if (options.suspectPlaceholder) {
      const looksPlaceholder = PLACEHOLDER_SECRET_REGEXES.some((re) => re.test(raw));
      if (looksPlaceholder) {
        return {
          name,
          level: 'CRITICAL',
          status: 'fail',
          detail: 'value matches the .env.example placeholder shape — DO NOT deploy this.',
        };
      }
    }
    return { name, level: 'INFO', status: 'ok' };
  }

  private checkNodeVersion(): ReadinessCheck {
    // The ecosystem minimum is Node 24, the LTS line (CA 2026-10-21); Node 22 is
    // maintenance-only and reaches end of life in April 2027. NestJS 12 is ESM-only and this
    // server is CommonJS, so it loads Nest through `require(esm)`, which is unflagged
    // throughout 24 (on 22 it needed 22.12: 22.0 and 22.11 failed every Nest import with
    // ERR_REQUIRE_ESM). Keep this in step with package.json `engines.node`.
    const [major] = process.version
      .replace(/^v/, '')
      .split('.')
      .map((part) => parseInt(part, 10));
    if (major >= 24) {
      return { name: 'node-version', level: 'INFO', status: 'ok', detail: process.version };
    }
    return {
      name: 'node-version',
      level: 'WARN',
      status: 'warn',
      detail: `${process.version} is below the documented minimum (node >= 24, the ecosystem LTS floor)`,
    };
  }

  // ── Log emission ──

  private emitBlock(report: ReadinessReport, trigger: 'boot' | 'manual'): void {
    const { summary, checks } = report;
    const banner = trigger === 'boot' ? 'Config readiness (boot)' : 'Config readiness (re-run)';
    const lines: string[] = [];
    lines.push('─────────────────────────────────────────────────────');
    lines.push(`${banner} — ok=${summary.ok} warn=${summary.warn} fail=${summary.fail}`);
    for (const check of checks) {
      const symbol = check.status === 'ok' ? '✓' : check.status === 'warn' ? '⚠' : '✗';
      const detail = check.detail ? ` — ${check.detail}` : '';
      lines.push(`  ${symbol} [${check.level}] ${check.name}${detail}`);
    }
    lines.push('─────────────────────────────────────────────────────');
    const message = lines.join('\n');
    // Always emit at WARN (yellow) when there's anything to flag — the red
    // ERROR rendering is hard to read on dark terminals; the ✗ markers and
    // `fail=N` in the banner remain greppable for severity.
    if (summary.fail > 0 || summary.warn > 0) this.logger.warn(message);
    else this.logger.log(message);
  }
}
