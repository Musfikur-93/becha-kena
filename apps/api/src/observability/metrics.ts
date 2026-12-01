import type { NextFunction, Request, Response } from 'express';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics
} from 'prom-client';

import { getPorichoyVerifyBreaker } from '../adapters/porichoy/index.js';
import { getQueueProducer } from '../jobs/queues.js';

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry, prefix: 'bechakena_' });

export const httpRequestDurationMs = new Histogram({
  name: 'bechakena_http_request_duration_ms',
  help: 'HTTP request latency in milliseconds',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [metricsRegistry]
});

export const rateLimitBlocksTotal = new Counter({
  name: 'bechakena_rate_limit_blocks_total',
  help: 'Total requests rejected with 429 RATE_LIMIT_EXCEEDED',
  labelNames: ['dimension'] as const,
  registers: [metricsRegistry]
});

export const phoneRevealsTotal = new Counter({
  name: 'bechakena_phone_reveals_total',
  help: 'Total Click-to-Reveal seller phone unmask events',
  labelNames: ['repeat_free'] as const,
  registers: [metricsRegistry]
});

export const porichoyCircuitBreakerState = new Gauge({
  name: 'bechakena_porichoy_circuit_breaker_state',
  help: 'Porichoy circuit breaker state (0 = closed, 1 = half-open, 2 = open)',
  registers: [metricsRegistry]
});

export const deadLetterQueueGauge = new Gauge({
  name: 'bechakena_bullmq_dead_letter_total',
  help: 'Total jobs currently parked in BullMQ dead_letter queue',
  registers: [metricsRegistry]
});

function normalizeMetricRoute(req: Request): string {
  if (req.route && typeof req.route.path === 'string') {
    return `${req.baseUrl}${req.route.path}`;
  }
  // Collapse 24-hex Mongo ObjectIds in fallback URLs to avoid high-cardinality label explosion
  return req.path.replace(/\b[a-f0-9]{24}\b/gi, ':id');
}

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
    httpRequestDurationMs.observe(
      {
        method: req.method,
        route: normalizeMetricRoute(req),
        status_code: String(res.statusCode)
      },
      durationMs
    );
  });
  next();
}

export async function renderPrometheusMetrics(): Promise<string> {
  try {
    const breaker = getPorichoyVerifyBreaker();
    const stateVal = breaker.opened ? 2 : breaker.halfOpen ? 1 : 0;
    porichoyCircuitBreakerState.set(stateVal);
  } catch {
    porichoyCircuitBreakerState.set(0);
  }

  try {
    const qh = await getQueueProducer().getQueueHealth();
    deadLetterQueueGauge.set(qh.deadLetterTotal);
  } catch {
    deadLetterQueueGauge.set(0);
  }

  return metricsRegistry.metrics();
}
