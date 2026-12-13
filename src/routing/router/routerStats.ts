import { RESOLUTION_KINDS, type ResolutionKind } from './resolveTournament';

/**
 * The router's counters, served on its health endpoint. In-process and reset on restart: they describe this
 * instance since it started, which is what a rig run reads.
 *
 * Two timings, both from the moment the router has the request's headers:
 *
 * - `routing`: until the upstream request is issued. The router's own work per request (resolving the tournament,
 *   choosing the upstream, copying headers). This is the part of the hop the router adds by computing.
 * - `upstreamHeaders`: until the upstream's response headers arrive. It includes the network hop to the upstream, a
 *   new connection when no kept-alive one is free, AND the upstream's own handling of the request, so it is an upper
 *   bound on the hop, not the hop. The hop itself is the difference between calling CFS through the router and
 *   calling it directly, which only a client-side comparison (the rig) measures.
 *
 * Percentiles come from the most recent {@link SAMPLE_WINDOW} samples of each timing.
 */

export const SAMPLE_WINDOW = 2048;

class Samples {
  private readonly values = new Float64Array(SAMPLE_WINDOW);
  private count = 0;

  add(ms: number) {
    this.values[this.count % SAMPLE_WINDOW] = ms;
    this.count += 1;
  }

  summary() {
    const size = Math.min(this.count, SAMPLE_WINDOW);
    if (!size) return { samples: 0, p50: null, p99: null };
    const sorted = Array.from(this.values.subarray(0, size)).sort((a, b) => a - b);
    const at = (q: number) => round(sorted[Math.min(size - 1, Math.ceil(q * size) - 1)]);
    return { samples: size, p50: at(0.5), p99: at(0.99) };
  }
}

const round = (ms: number) => Math.round(ms * 1000) / 1000;

const byKind = () => Object.fromEntries(RESOLUTION_KINDS.map((kind) => [kind, 0])) as Record<ResolutionKind, number>;

export class RouterStats {
  private readonly startedAt = Date.now();
  private readonly requests = byKind();
  private readonly upgrades = byKind();
  private upstreamErrors = 0;
  private clientErrors = 0;
  private readonly routing = new Samples();
  private readonly upstreamHeaders = new Samples();

  countRequest(kind: ResolutionKind) {
    this.requests[kind] += 1;
  }

  countUpgrade(kind: ResolutionKind) {
    this.upgrades[kind] += 1;
  }

  countUpstreamError() {
    this.upstreamErrors += 1;
  }

  countClientError() {
    this.clientErrors += 1;
  }

  recordRouting(ms: number) {
    this.routing.add(ms);
  }

  recordUpstreamHeaders(ms: number) {
    this.upstreamHeaders.add(ms);
  }

  snapshot() {
    const total = (counts: Record<ResolutionKind, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
    return {
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      requests: { total: total(this.requests), byResolution: { ...this.requests } },
      upgrades: { total: total(this.upgrades), byResolution: { ...this.upgrades } },
      upstreamErrors: this.upstreamErrors,
      clientErrors: this.clientErrors,
      latencyMs: {
        routing: this.routing.summary(),
        upstreamHeaders: this.upstreamHeaders.summary(),
      },
    };
  }
}
