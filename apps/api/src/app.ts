import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Router } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';

import { apiVersionMiddleware } from './api/middlewares/apiVersion.js';
import { globalErrorHandler } from './api/middlewares/errorHandler.js';
import { notFoundMiddleware } from './api/middlewares/notFound.js';
import { requestIdMiddleware } from './api/middlewares/requestId.js';
import { requestLoggerMiddleware } from './api/middlewares/requestLogger.js';
import {
  csrfOriginGuard,
  mongoSanitizeMiddleware
} from './api/middlewares/securityHardening.js';
import { createV1Router } from './api/routes/v1/index.js';
import { config } from './config/env.js';
import {
  metricsMiddleware,
  metricsRegistry,
  renderPrometheusMetrics
} from './observability/metrics.js';
import { generateOpenApiDocument } from './openapi/generator.js';
import { AppError } from './utils/AppError.js';
import { constantTimeEqual } from './utils/crypto.js';

export interface CreateAppOptions {
  registerExtraRoutes?: (v1Router: Router) => void;
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();

  app.set('trust proxy', 1);
  app.set('etag', 'weak');

  const baseHelmet = helmet({
    frameguard: { action: 'deny' },
    hsts: { maxAge: 31536000, includeSubDomains: true },
    noSniff: true
  });
  const docsHelmet = helmet({
    frameguard: { action: 'deny' },
    hsts: { maxAge: 31536000, includeSubDomains: true },
    noSniff: true,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:']
      }
    }
  });

  app.use((req, res, next) => {
    if (config.NODE_ENV !== 'production' && req.path.startsWith('/api/v1/docs')) {
      docsHelmet(req, res, next);
      return;
    }
    baseHelmet(req, res, next);
  });

  app.use(
    cors({
      origin: config.WEB_ORIGIN,
      credentials: true
    })
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));
  app.use(requestIdMiddleware);
  app.use(requestLoggerMiddleware);
  app.use(metricsMiddleware);
  app.use(csrfOriginGuard);
  app.use(mongoSanitizeMiddleware);

  app.get('/metrics', async (req, res, next) => {
    const authHeader =
      typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : '';
    const prefix = 'Bearer ';
    const provided = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length).trim() : '';

    if (!provided || !constantTimeEqual(provided, config.METRICS_TOKEN)) {
      next(AppError.unauthorized('Valid internal metrics Bearer token required.'));
      return;
    }

    try {
      const body = await renderPrometheusMetrics();
      res.setHeader('Content-Type', metricsRegistry.contentType);
      res.status(200).send(body);
    } catch (err) {
      next(err);
    }
  });

  app.use(apiVersionMiddleware);

  if (config.NODE_ENV !== 'production') {
    const openApiDoc = generateOpenApiDocument();
    app.get('/api/v1/openapi.json', (_req, res) => {
      res.status(200).json(openApiDoc);
    });
    app.use('/api/v1/docs', swaggerUi.serve, swaggerUi.setup(openApiDoc));
  }

  const v1Router = createV1Router();
  if (options.registerExtraRoutes) {
    options.registerExtraRoutes(v1Router);
  }
  app.use('/api/v1', v1Router);

  app.use(notFoundMiddleware);
  app.use(globalErrorHandler);

  return app;
}
