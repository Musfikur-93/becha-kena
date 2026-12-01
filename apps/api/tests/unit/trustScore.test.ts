import { describe, expect, it } from 'vitest';

import { computeTrustScore } from '../../src/jobs/workers/trustScore.worker.js';

describe('Phase B16 Unit: Trust Score Recency & Deal-Count Formula', () => {
  it('returns 0.0 for zero reviews or zero completed deals', () => {
    expect(computeTrustScore([], 10)).toBe(0.0);
    expect(computeTrustScore([{ rating: 5, createdAt: new Date() }], 0)).toBe(0.0);
  });

  it('scales by min(1, completedDealsCount / 10): 1 five-star review + 1 deal = 0.5, 10 deals = 5.0', () => {
    const sample = [{ rating: 5, createdAt: new Date() }];
    expect(computeTrustScore(sample, 1)).toBe(0.5);
    expect(computeTrustScore(sample, 5)).toBe(2.5);
    expect(computeTrustScore(sample, 10)).toBe(5.0);
    expect(computeTrustScore(sample, 25)).toBe(5.0);
  });

  it('weights reviews older than 90 days at 0.70 vs recent 1.0', () => {
    const now = new Date('2026-11-26T00:00:00.000Z');
    const recent = { rating: 5, createdAt: new Date('2026-11-01T00:00:00.000Z') };
    const old = { rating: 1, createdAt: new Date('2026-06-01T00:00:00.000Z') };
    // weightedSum = 5*1.0 + 1*0.7 = 5.7, totalWeight = 1.7 => base = 3.3529 -> round1 = 3.4
    expect(computeTrustScore([recent, old], 10, now)).toBe(3.4);
  });
});
