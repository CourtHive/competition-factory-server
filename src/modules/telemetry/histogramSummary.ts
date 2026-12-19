import type { createHistogram } from 'node:perf_hooks';

type Histogram = ReturnType<typeof createHistogram>;

/** Count and p50/p99/max in milliseconds of a nanosecond histogram; null figures for an empty one. */
export function summarizeHistogram(histogram: Pick<Histogram, 'count' | 'percentile' | 'max'>) {
  const ms = (n: number) => n / 1e6;
  const { count } = histogram;
  return {
    count,
    p50: count ? ms(histogram.percentile(50)) : null,
    p99: count ? ms(histogram.percentile(99)) : null,
    max: count ? ms(histogram.max) : null,
  };
}
