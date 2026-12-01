import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { containsPhoneNumber, containsUrl } from '@becha-kena/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { OPENAPI_ROUTE_SPECS, generateOpenApiDocument } from '../../src/openapi/generator.js';
import { hardBlock, softWarn } from '../../src/utils/chatSafety.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface SpecEndpointRow {
  id: string;
  domain: string;
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  auth: string;
}

function parseApiSpecMasterTable(): SpecEndpointRow[] {
  const specPath = path.resolve(__dirname, '../../../../docs/api-spec.md');
  const raw = fs.readFileSync(specPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  const startIdx = lines.findIndex((l) => l.startsWith('## 2. Master Endpoint Index'));
  const endIdx = lines.findIndex((l, idx) => idx > startIdx && l.startsWith('## 3. '));

  const tableLines = lines.slice(startIdx, endIdx);
  const rows: SpecEndpointRow[] = [];

  for (const line of tableLines) {
    if (!line.startsWith('|')) continue;
    const cols = line
      .split('|')
      .map((c) => c.trim())
      .filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);

    if (cols.length < 5) continue;
    const [id, domain, rawMethod, rawPath, auth] = cols;
    if (!id || id === '#' || id.startsWith(':---')) continue;

    const method = (rawMethod ?? '').replace(/`/g, '').toLowerCase() as SpecEndpointRow['method'];
    const cleanPath = (rawPath ?? '').replace(/`/g, '');
    if (cleanPath.startsWith('/api/v1/')) {
      rows.push({
        id,
        domain: (domain ?? '').replace(/\*/g, ''),
        method,
        path: cleanPath,
        auth: (auth ?? '').replace(/`/g, '')
      });
    }
  }

  return rows;
}

describe('Phase B21: OpenAPI Parity, Observability & Security Hardening', () => {
  const app = createApp({
    registerExtraRoutes(router) {
      router.post('/__hardening/echo', (req, res) => {
        res.json({
          success: true,
          data: {
            body: req.body,
            query: req.query
          }
        });
      });
    }
  });

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
  });

  afterAll(async () => {
    teardownTestRedis();
    await disconnectTestDb();
  });

  describe('Master Endpoint Drift & OpenAPI 3.1 Contract Parity', () => {
    it('registers every endpoint from docs/api-spec.md §2 in OpenAPI 3.1 and live Express router with documented auth guard', async () => {
      const specRows = parseApiSpecMasterTable();
      expect(specRows.length).toBeGreaterThanOrEqual(55);

      const generated = generateOpenApiDocument() as {
        openapi: string;
        paths: Record<string, Record<string, unknown>>;
      };
      expect(generated.openapi).toBe('3.1.0');

      const repoOpenApiPath = path.resolve(__dirname, '../../../../openapi.json');
      expect(fs.existsSync(repoOpenApiPath)).toBe(true);
      const diskDoc = JSON.parse(fs.readFileSync(repoOpenApiPath, 'utf8')) as {
        paths: Record<string, Record<string, unknown>>;
      };

      const fakeObjectId = '6735e0a01234567890abcde1';

      for (const row of specRows) {
        const openApiPath = row.path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');

        const routeSpec = OPENAPI_ROUTE_SPECS.find(
          (r) => r.method === row.method && r.expressPath === row.path
        );
        expect(routeSpec, `Missing OPENAPI_ROUTE_SPECS entry for ${row.method.toUpperCase()} ${row.path}`).toBeDefined();

        expect(
          generated.paths[openApiPath]?.[row.method],
          `Missing generated OpenAPI path ${row.method.toUpperCase()} ${openApiPath}`
        ).toBeDefined();

        expect(
          diskDoc.paths[openApiPath]?.[row.method],
          `openapi.json on disk is out of sync for ${row.method.toUpperCase()} ${openApiPath}`
        ).toBeDefined();

        // Probe live Express route to prove no 404 drift and verify auth guard enforcement
        const concretePath = row.path
          .replace(':offerId', fakeObjectId)
          .replace(':id', fakeObjectId)
          .replace(':slug', 'mobiles-tablets');

        const agent = request(app);
        const res = await agent[row.method](concretePath).send({});

        if (row.auth.startsWith('AUTH:') || row.auth === 'REFRESH_COOKIE') {
          expect(
            res.status,
            `Expected 401 unauthenticated guard on ${row.method.toUpperCase()} ${row.path}, got ${res.status}`
          ).toBe(401);
        } else if (row.auth === 'PUBLIC + TURNSTILE') {
          // Turnstile middleware rejects missing X-Turnstile-Token with 400 before hitting 404
          expect(
            res.status,
            `Expected Turnstile guard (400) on ${row.method.toUpperCase()} ${row.path}, got ${res.status}`
          ).toBe(400);
        } else {
          // Pure PUBLIC route must never require auth (401/403) and must never hit Express 404 route-not-found handler
          expect([200, 400, 404]).toContain(res.status);
          if (res.status === 404) {
            expect(String(res.body?.error?.message ?? '')).not.toContain('Route ');
          }
        }
      }
    });

    it('serves /api/v1/openapi.json and /api/v1/docs Swagger UI in non-production with tailored CSP', async () => {
      const jsonRes = await request(app).get('/api/v1/openapi.json');
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.body.openapi).toBe('3.1.0');

      const docsRes = await request(app).get('/api/v1/docs/');
      expect(docsRes.status).toBe(200);
      expect(docsRes.text).toContain('swagger-ui');
      expect(docsRes.headers['content-security-policy']).toContain("script-src 'self' 'unsafe-inline'");
    });
  });

  describe('Observability: Liveness, Readiness & Prometheus /metrics', () => {
    it('serves /api/v1/health/live and /api/v1/health/ready 200 when Mongo and Redis are healthy', async () => {
      const live = await request(app).get('/api/v1/health/live');
      expect(live.status).toBe(200);
      expect(live.body.data.status).toBe('live');

      const ready = await request(app).get('/api/v1/health/ready');
      expect(ready.status).toBe(200);
      expect(ready.body.data).toMatchObject({
        status: 'ready',
        mongo: 'up',
        redis: 'up'
      });
    });

    it('protects /metrics behind Bearer METRICS_TOKEN and exposes custom Prometheus metrics', async () => {
      const noToken = await request(app).get('/metrics');
      expect(noToken.status).toBe(401);

      const wrongToken = await request(app)
        .get('/metrics')
        .set('Authorization', 'Bearer wrong-token-value');
      expect(wrongToken.status).toBe(401);

      const valid = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${config.METRICS_TOKEN}`);
      expect(valid.status).toBe(200);
      expect(valid.headers['content-type']).toContain('text/plain');
      expect(valid.text).toContain('bechakena_http_request_duration_ms');
      expect(valid.text).toContain('bechakena_rate_limit_blocks_total');
      expect(valid.text).toContain('bechakena_phone_reveals_total');
      expect(valid.text).toContain('bechakena_porichoy_circuit_breaker_state');
      expect(valid.text).toContain('bechakena_bullmq_dead_letter_total');
    });
  });

  describe('Security Hardening: Headers, CSRF Origin Guard, Mongo Sanitizer & ReDoS', () => {
    it('emits strict Helmet security headers (X-Frame-Options DENY, nosniff, HSTS)', async () => {
      const res = await request(app).get('/api/v1/health/live');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['strict-transport-security']).toContain('max-age=31536000');
    });

    it('blocks cross-origin state-changing requests (CSRF defense) while permitting matching WEB_ORIGIN', async () => {
      const crossOrigin = await request(app)
        .post('/api/v1/__hardening/echo')
        .set('Origin', 'https://evil-attacker.example.com')
        .send({ hello: 'world' });
      expect(crossOrigin.status).toBe(403);
      expect(crossOrigin.body.error.code).toBe('FORBIDDEN');

      const sameOrigin = await request(app)
        .post('/api/v1/__hardening/echo')
        .set('Origin', config.WEB_ORIGIN)
        .send({ hello: 'world' });
      expect(sameOrigin.status).toBe(200);
    });

    it('strips MongoDB operator keys ($ prefix and dotted paths) from req.body and req.query', async () => {
      const res = await request(app)
        .post('/api/v1/__hardening/echo?$where=malicious&safeQuery=ok')
        .send({
          safeField: 'clean',
          $gt: 9999,
          'nested.dotted': 'blocked',
          nestedObj: {
            keep: true,
            $ne: null
          }
        });

      expect(res.status).toBe(200);
      expect(res.body.data.body).toEqual({
        safeField: 'clean',
        nestedObj: { keep: true }
      });
      expect(res.body.data.query).toEqual({
        safeQuery: 'ok'
      });
    });

    it('evaluates all content guard & chat safety regexes in linear time (<50ms) on 10,000-char adversarial strings', () => {
      const adversarialPayloads = [
        'a'.repeat(10_000),
        '8'.repeat(10_000),
        `017${' '.repeat(10_000)}12345678`,
        'example '.repeat(1_500),
        'বিকাশ না '.repeat(1_200)
      ];

      for (const payload of adversarialPayloads) {
        const start = performance.now();
        containsPhoneNumber(payload);
        containsUrl(payload);
        hardBlock(payload);
        softWarn(payload);
        const elapsedMs = performance.now() - start;
        expect(elapsedMs).toBeLessThan(50);
      }
    });
  });
});
