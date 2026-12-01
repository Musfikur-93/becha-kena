import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  extendZodWithOpenApi
} from '@asteasolutions/zod-to-openapi';
import {
  adminAppealDecisionSchema,
  adminBanUserSchema,
  adminKycDecisionSchema,
  adminListingModerationDecisionSchema,
  adminReportActionSchema,
  adminReportsQuerySchema,
  adminTotpConfirmSchema,
  adminUpdateCategorySchema,
  adminWarrantExportSchema,
  appealUploadUrlsSchema,
  confirmPurchaseSchema,
  createAppealSchema,
  createChatThreadSchema,
  createListingSchema,
  createReportSchema,
  createReviewSchema,
  deleteAccountSchema,
  kycSubmitSchema,
  kycUpgradeAdultSchema,
  kycUploadUrlsSchema,
  listChatMessagesQuerySchema,
  listChatThreadsQuerySchema,
  listNotificationsQuerySchema,
  listReviewsQuerySchema,
  markSoldSchema,
  objectIdSchema,
  otpRequestSchema,
  otpVerifySchema,
  pdpQuerySchema,
  phoneMigrationSchema,
  pinVerifySchema,
  respondToOfferSchema,
  searchListingsQuerySchema,
  sellerDashboardQuerySchema,
  sendMessageSchema,
  updateListingSchema,
  updateProfileSchema,
  updateReviewSchema
} from '@becha-kena/shared';
import { z } from 'zod';

extendZodWithOpenApi(z);

export interface OpenApiRouteSpec {
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string; // OpenAPI path e.g. /api/v1/listings/{id}
  expressPath: string; // api-spec path e.g. /api/v1/listings/:id
  tag: string;
  summary: string;
  security?: Array<Record<string, string[]>>;
  bodySchema?: z.ZodTypeAny;
  querySchema?: z.ZodObject<z.ZodRawShape>;
  paramsSchema?: z.ZodObject<z.ZodRawShape>;
  successStatus?: 200 | 201;
}

const idParam = z.object({ id: objectIdSchema });
const slugParam = z.object({ slug: z.string().min(1) });
const offerParam = z.object({ id: objectIdSchema, offerId: objectIdSchema });
const geoQuery = z.object({
  division: z.string().optional(),
  district: z.string().optional(),
  lat: z.coerce.number().optional(),
  lng: z.coerce.number().optional()
});

export const OPENAPI_ROUTE_SPECS: OpenApiRouteSpec[] = [
  // Health
  { method: 'get', path: '/api/v1/health', expressPath: '/api/v1/health', tag: 'System', summary: 'Overall service health status' },
  { method: 'get', path: '/api/v1/health/live', expressPath: '/api/v1/health/live', tag: 'System', summary: 'Container liveness probe' },
  { method: 'get', path: '/api/v1/health/ready', expressPath: '/api/v1/health/ready', tag: 'System', summary: 'MongoDB + Redis readiness probe' },

  // Domain 1: Auth (#1-#6)
  {
    method: 'post',
    path: '/api/v1/auth/otp/request',
    expressPath: '/api/v1/auth/otp/request',
    tag: 'Auth',
    summary: 'Request 6-digit SMS OTP',
    security: [{ turnstileToken: [], deviceIdHeader: [] }],
    bodySchema: otpRequestSchema
  },
  {
    method: 'post',
    path: '/api/v1/auth/otp/verify',
    expressPath: '/api/v1/auth/otp/verify',
    tag: 'Auth',
    summary: 'Verify SMS OTP and issue HttpOnly JWT + Refresh cookies',
    security: [{ deviceIdHeader: [] }],
    bodySchema: otpVerifySchema
  },
  {
    method: 'post',
    path: '/api/v1/auth/refresh',
    expressPath: '/api/v1/auth/refresh',
    tag: 'Auth',
    summary: 'Rotate refresh token and issue new access token',
    security: [{ refreshTokenCookie: [] }]
  },
  {
    method: 'post',
    path: '/api/v1/auth/logout',
    expressPath: '/api/v1/auth/logout',
    tag: 'Auth',
    summary: 'Revoke session(s) and clear cookies',
    security: [{ accessTokenCookie: [] }]
  },
  {
    method: 'post',
    path: '/api/v1/auth/pin/verify',
    expressPath: '/api/v1/auth/pin/verify',
    tag: 'Auth',
    summary: 'Verify 6-digit security PIN for dormant account on new device',
    security: [{ accessTokenCookie: [], deviceIdHeader: [] }],
    bodySchema: pinVerifySchema
  },
  {
    method: 'post',
    path: '/api/v1/auth/phone-migration',
    expressPath: '/api/v1/auth/phone-migration',
    tag: 'Auth',
    summary: 'Migrate verified seller account after SIM loss via NID + selfie match',
    security: [{ accessTokenCookie: [], deviceIdHeader: [] }],
    bodySchema: phoneMigrationSchema
  },

  // Domain 2: Users & Notifications (#7-#10 + #10b-#10d)
  {
    method: 'get',
    path: '/api/v1/users/me',
    expressPath: '/api/v1/users/me',
    tag: 'Users',
    summary: 'Get authenticated user profile and preferences',
    security: [{ accessTokenCookie: [] }]
  },
  {
    method: 'patch',
    path: '/api/v1/users/me',
    expressPath: '/api/v1/users/me',
    tag: 'Users',
    summary: 'Update user profile, location, PIN, or notification preferences',
    security: [{ accessTokenCookie: [] }],
    bodySchema: updateProfileSchema
  },
  {
    method: 'get',
    path: '/api/v1/users/{id}/public-profile',
    expressPath: '/api/v1/users/:id/public-profile',
    tag: 'Users',
    summary: 'Get public seller profile and trust badge',
    paramsSchema: idParam
  },
  {
    method: 'delete',
    path: '/api/v1/users/me',
    expressPath: '/api/v1/users/me',
    tag: 'Users',
    summary: 'Soft-delete user account, listings, and lock open chat threads',
    security: [{ accessTokenCookie: [] }],
    bodySchema: deleteAccountSchema
  },
  {
    method: 'get',
    path: '/api/v1/notifications',
    expressPath: '/api/v1/notifications',
    tag: 'Notifications',
    summary: 'Get cursor-paginated in-app notifications and unread count',
    security: [{ accessTokenCookie: [] }],
    querySchema: listNotificationsQuerySchema
  },
  {
    method: 'patch',
    path: '/api/v1/notifications/{id}/read',
    expressPath: '/api/v1/notifications/:id/read',
    tag: 'Notifications',
    summary: 'Mark single notification read',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam
  },
  {
    method: 'post',
    path: '/api/v1/notifications/read-all',
    expressPath: '/api/v1/notifications/read-all',
    tag: 'Notifications',
    summary: 'Mark all notifications read',
    security: [{ accessTokenCookie: [] }]
  },

  // Domain 3: e-KYC (#11-#14)
  {
    method: 'post',
    path: '/api/v1/kyc/upload-urls',
    expressPath: '/api/v1/kyc/upload-urls',
    tag: 'e-KYC',
    summary: 'Generate 5-minute presigned PUT URLs for private NID & selfie uploads',
    security: [{ accessTokenCookie: [] }],
    bodySchema: kycUploadUrlsSchema
  },
  {
    method: 'post',
    path: '/api/v1/kyc/submit',
    expressPath: '/api/v1/kyc/submit',
    tag: 'e-KYC',
    summary: 'Submit Adult or Under-18 Guardian e-KYC for Porichoy verification',
    security: [{ accessTokenCookie: [], idempotencyKey: [] }],
    bodySchema: kycSubmitSchema
  },
  {
    method: 'get',
    path: '/api/v1/kyc/status',
    expressPath: '/api/v1/kyc/status',
    tag: 'e-KYC',
    summary: 'Get current e-KYC verification status',
    security: [{ accessTokenCookie: [] }]
  },
  {
    method: 'post',
    path: '/api/v1/kyc/upgrade-adult',
    expressPath: '/api/v1/kyc/upgrade-adult',
    tag: 'e-KYC',
    summary: 'Upgrade minor guardian-linked seller account to own Adult Smart NID at 18+',
    security: [{ accessTokenCookie: [], idempotencyKey: [] }],
    bodySchema: kycUpgradeAdultSchema
  },

  // Domain 4: Categories & Geo (#15-#17)
  {
    method: 'get',
    path: '/api/v1/categories',
    expressPath: '/api/v1/categories',
    tag: 'Catalog',
    summary: 'Get full 3-level category tree with dynamic attribute schemas and price floors'
  },
  {
    method: 'get',
    path: '/api/v1/categories/{slug}',
    expressPath: '/api/v1/categories/:slug',
    tag: 'Catalog',
    summary: 'Get single category details by slug',
    paramsSchema: slugParam
  },
  {
    method: 'get',
    path: '/api/v1/geo/locations',
    expressPath: '/api/v1/geo/locations',
    tag: 'Geo',
    summary: 'Get Bangladesh Division > District > Thana hierarchy or reverse-geocode coordinates',
    querySchema: geoQuery
  },

  // Domain 5: Media (#18)
  {
    method: 'post',
    path: '/api/v1/media/upload-photo',
    expressPath: '/api/v1/media/upload-photo',
    tag: 'Media',
    summary: 'Upload, magic-byte verify, EXIF-strip, and compress single photo to <300KB WebP',
    security: [{ accessTokenCookie: [] }],
    successStatus: 201
  },

  // Domain 6: Listings, Search & Click-to-Reveal (#19-#25)
  {
    method: 'get',
    path: '/api/v1/listings',
    expressPath: '/api/v1/listings',
    tag: 'Listings',
    summary: 'Geospatial radius & full-text search feed with auto-expansion and cursor pagination',
    querySchema: searchListingsQuerySchema
  },
  {
    method: 'get',
    path: '/api/v1/listings/{id}',
    expressPath: '/api/v1/listings/:id',
    tag: 'Listings',
    summary: 'Get Product Details Page (PDP) with masked phone and Seller Trust Card',
    paramsSchema: idParam,
    querySchema: pdpQuerySchema
  },
  {
    method: 'post',
    path: '/api/v1/listings/{id}/reveal-phone',
    expressPath: '/api/v1/listings/:id/reveal-phone',
    tag: 'Listings',
    summary: 'Click-to-Reveal seller contact phone (rate-limited with 7-day free re-view)',
    security: [{ accessTokenCookie: [], deviceIdHeader: [] }],
    paramsSchema: idParam
  },
  {
    method: 'post',
    path: '/api/v1/listings',
    expressPath: '/api/v1/listings',
    tag: 'Listings',
    summary: 'Create new listing inside 5-ad ACID quota lock',
    security: [{ accessTokenCookie: [], deviceIdHeader: [], idempotencyKey: [] }],
    bodySchema: createListingSchema,
    successStatus: 201
  },
  {
    method: 'patch',
    path: '/api/v1/listings/{id}',
    expressPath: '/api/v1/listings/:id',
    tag: 'Listings',
    summary: 'Edit listing (triggers fast-track re-moderation on major changes)',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: updateListingSchema
  },
  {
    method: 'delete',
    path: '/api/v1/listings/{id}',
    expressPath: '/api/v1/listings/:id',
    tag: 'Listings',
    summary: 'Soft-delete listing, free quota slot, and lock linked chat threads',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam
  },
  {
    method: 'post',
    path: '/api/v1/listings/{id}/renew',
    expressPath: '/api/v1/listings/:id/renew',
    tag: 'Listings',
    summary: '1-click 30-day listing renewal',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam
  },

  // Domain 7: Seller Dashboard & Deal Attribution (#26-#29)
  {
    method: 'get',
    path: '/api/v1/seller/dashboard',
    expressPath: '/api/v1/seller/dashboard',
    tag: 'Seller & Deals',
    summary: 'Get Seller Dashboard quota meter, 30d KPIs, and tabbed listings',
    security: [{ accessTokenCookie: [] }],
    querySchema: sellerDashboardQuerySchema
  },
  {
    method: 'get',
    path: '/api/v1/listings/{id}/eligible-buyers',
    expressPath: '/api/v1/listings/:id/eligible-buyers',
    tag: 'Seller & Deals',
    summary: 'Get union of chat and phone-reveal candidate buyers for Mark as Sold',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam
  },
  {
    method: 'post',
    path: '/api/v1/listings/{id}/mark-sold',
    expressPath: '/api/v1/listings/:id/mark-sold',
    tag: 'Seller & Deals',
    summary: 'Mark listing sold to eligible buyer, free quota, lock chats, and request confirmation',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: markSoldSchema
  },
  {
    method: 'post',
    path: '/api/v1/listings/{id}/confirm-purchase',
    expressPath: '/api/v1/listings/:id/confirm-purchase',
    tag: 'Seller & Deals',
    summary: 'Buyer confirms or disputes completed purchase',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: confirmPurchaseSchema
  },

  // Domain 8: Chat & Atomic Offers (#30-#34)
  {
    method: 'post',
    path: '/api/v1/chats/threads',
    expressPath: '/api/v1/chats/threads',
    tag: 'Chat',
    summary: 'Find or create unique 1-to-1 buyer-listing chat thread',
    security: [{ accessTokenCookie: [] }],
    bodySchema: createChatThreadSchema
  },
  {
    method: 'get',
    path: '/api/v1/chats/threads',
    expressPath: '/api/v1/chats/threads',
    tag: 'Chat',
    summary: 'Get cursor-paginated chat inbox',
    security: [{ accessTokenCookie: [] }],
    querySchema: listChatThreadsQuerySchema
  },
  {
    method: 'get',
    path: '/api/v1/chats/threads/{id}/messages',
    expressPath: '/api/v1/chats/threads/:id/messages',
    tag: 'Chat',
    summary: 'Get message history in thread and reset caller unread count',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    querySchema: listChatMessagesQuerySchema
  },
  {
    method: 'post',
    path: '/api/v1/chats/threads/{id}/messages',
    expressPath: '/api/v1/chats/threads/:id/messages',
    tag: 'Chat',
    summary: 'Send chat message or propose formal price offer (idempotent + safety filtered)',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: sendMessageSchema,
    successStatus: 201
  },
  {
    method: 'post',
    path: '/api/v1/chats/threads/{id}/offers/{offerId}/respond',
    expressPath: '/api/v1/chats/threads/:id/offers/:offerId/respond',
    tag: 'Chat',
    summary: 'Accept (ACID __v lock), Reject, or Counter a pending offer',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: offerParam,
    bodySchema: respondToOfferSchema
  },

  // Domain 9: Verified Reviews (#35-#37)
  {
    method: 'post',
    path: '/api/v1/listings/{id}/reviews',
    expressPath: '/api/v1/listings/:id/reviews',
    tag: 'Reviews',
    summary: 'Submit verified buyer review and enqueue seller trustScore recalculation',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: createReviewSchema,
    successStatus: 201
  },
  {
    method: 'patch',
    path: '/api/v1/reviews/{id}',
    expressPath: '/api/v1/reviews/:id',
    tag: 'Reviews',
    summary: 'Edit review within 48-hour window',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: updateReviewSchema
  },
  {
    method: 'get',
    path: '/api/v1/users/{id}/reviews',
    expressPath: '/api/v1/users/:id/reviews',
    tag: 'Reviews',
    summary: 'Get public seller reviews feed',
    paramsSchema: idParam,
    querySchema: listReviewsQuerySchema
  },

  // Domain 10: Trust & Safety Reports & Ban Appeals (#38-#39 + #39b)
  {
    method: 'post',
    path: '/api/v1/reports',
    expressPath: '/api/v1/reports',
    tag: 'Safety',
    summary: 'Submit abuse/scam report with immutable server-side evidence snapshot',
    security: [{ accessTokenCookie: [] }],
    bodySchema: createReportSchema,
    successStatus: 201
  },
  {
    method: 'post',
    path: '/api/v1/appeals/upload-urls',
    expressPath: '/api/v1/appeals/upload-urls',
    tag: 'Safety',
    summary: 'Generate presigned PUT URLs for ban appeal supporting evidence (OTP proof)',
    security: [{ turnstileToken: [] }],
    bodySchema: appealUploadUrlsSchema
  },
  {
    method: 'post',
    path: '/api/v1/appeals',
    expressPath: '/api/v1/appeals',
    tag: 'Safety',
    summary: 'Submit ban/suspension appeal verified via phone OTP proof',
    security: [{ turnstileToken: [] }],
    bodySchema: createAppealSchema,
    successStatus: 201
  },

  // Domain 11: Internal Admin & Compliance (#40-#48 + #48b-#48e)
  {
    method: 'post',
    path: '/api/v1/admin/2fa/enroll',
    expressPath: '/api/v1/admin/2fa/enroll',
    tag: 'Admin',
    summary: 'Initialize staff TOTP 2FA secret and QR URI',
    security: [{ accessTokenCookie: [] }]
  },
  {
    method: 'post',
    path: '/api/v1/admin/2fa/confirm',
    expressPath: '/api/v1/admin/2fa/confirm',
    tag: 'Admin',
    summary: 'Confirm staff TOTP 2FA enrollment',
    security: [{ accessTokenCookie: [] }],
    bodySchema: adminTotpConfirmSchema
  },
  {
    method: 'get',
    path: '/api/v1/admin/kyc-queue',
    expressPath: '/api/v1/admin/kyc-queue',
    tag: 'Admin',
    summary: 'List manual review e-KYC queue with audited 15-min presigned URLs',
    security: [{ accessTokenCookie: [] }]
  },
  {
    method: 'post',
    path: '/api/v1/admin/kyc/{id}/decision',
    expressPath: '/api/v1/admin/kyc/:id/decision',
    tag: 'Admin',
    summary: 'Approve or reject manual review e-KYC submission',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: adminKycDecisionSchema
  },
  {
    method: 'get',
    path: '/api/v1/admin/reports',
    expressPath: '/api/v1/admin/reports',
    tag: 'Admin',
    summary: 'Get moderation reports queue and escalated listings',
    security: [{ accessTokenCookie: [] }],
    querySchema: adminReportsQuerySchema
  },
  {
    method: 'patch',
    path: '/api/v1/admin/reports/{id}',
    expressPath: '/api/v1/admin/reports/:id',
    tag: 'Admin',
    summary: 'Resolve or dismiss report and execute least-privilege enforcement action',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: adminReportActionSchema
  },
  {
    method: 'post',
    path: '/api/v1/admin/listings/{id}/moderation-decision',
    expressPath: '/api/v1/admin/listings/:id/moderation-decision',
    tag: 'Admin',
    summary: 'Approve or reject escalated listing re-moderation',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: adminListingModerationDecisionSchema
  },
  {
    method: 'get',
    path: '/api/v1/admin/appeals',
    expressPath: '/api/v1/admin/appeals',
    tag: 'Admin',
    summary: 'List ban appeals queue with presigned evidence URLs',
    security: [{ accessTokenCookie: [] }]
  },
  {
    method: 'post',
    path: '/api/v1/admin/appeals/{id}/decision',
    expressPath: '/api/v1/admin/appeals/:id/decision',
    tag: 'Admin',
    summary: 'Approve (reinstate) or reject ban appeal',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: adminAppealDecisionSchema
  },
  {
    method: 'post',
    path: '/api/v1/admin/users/{id}/ban',
    expressPath: '/api/v1/admin/users/:id/ban',
    tag: 'Admin',
    summary: 'Execute Global Kill Switch permanent ban with TOTP + contamination rule',
    security: [{ accessTokenCookie: [], adminTotpHeader: [] }],
    paramsSchema: idParam,
    bodySchema: adminBanUserSchema
  },
  {
    method: 'post',
    path: '/api/v1/admin/warrant-export',
    expressPath: '/api/v1/admin/warrant-export',
    tag: 'Admin',
    summary: 'Export AES-256 encrypted forensic legal warrant ZIP bundle',
    security: [{ accessTokenCookie: [], adminTotpHeader: [] }],
    bodySchema: adminWarrantExportSchema
  },
  {
    method: 'get',
    path: '/api/v1/admin/queue-health',
    expressPath: '/api/v1/admin/queue-health',
    tag: 'Admin',
    summary: 'Inspect BullMQ queue depths and dead_letter queue status',
    security: [{ accessTokenCookie: [] }]
  },
  {
    method: 'patch',
    path: '/api/v1/admin/categories/{id}',
    expressPath: '/api/v1/admin/categories/:id',
    tag: 'Admin',
    summary: 'Update category price floor / active state and invalidate Redis tree cache',
    security: [{ accessTokenCookie: [] }],
    paramsSchema: idParam,
    bodySchema: adminUpdateCategorySchema
  }
];

export function generateOpenApiDocument(): Record<string, unknown> {
  const registry = new OpenAPIRegistry();

  registry.registerComponent('securitySchemes', 'accessTokenCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'bk_access_token',
    description: '15-minute HttpOnly JWT access token cookie'
  });
  registry.registerComponent('securitySchemes', 'refreshTokenCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'bk_refresh_token',
    description: '30-day rotating HttpOnly refresh token cookie'
  });
  registry.registerComponent('securitySchemes', 'adminTotpHeader', {
    type: 'apiKey',
    in: 'header',
    name: 'X-Admin-TOTP',
    description: 'Replay-protected 6-digit TOTP step-up code'
  });
  registry.registerComponent('securitySchemes', 'turnstileToken', {
    type: 'apiKey',
    in: 'header',
    name: 'X-Turnstile-Token',
    description: 'Cloudflare Turnstile bot challenge token'
  });
  registry.registerComponent('securitySchemes', 'deviceIdHeader', {
    type: 'apiKey',
    in: 'header',
    name: 'X-Device-Id',
    description: 'Client device fingerprint UUID'
  });
  registry.registerComponent('securitySchemes', 'idempotencyKey', {
    type: 'apiKey',
    in: 'header',
    name: 'Idempotency-Key',
    description: 'UUIDv4 request deduplication key (24h TTL)'
  });

  const standardSuccessSchema = registry.register(
    'ApiSuccessEnvelope',
    z.object({
      success: z.literal(true),
      data: z.record(z.string(), z.unknown()).or(z.array(z.unknown())),
      meta: z
        .object({
          nextCursor: z.string().nullable(),
          hasMore: z.boolean(),
          expandedRadiusKm: z.number().nullable().optional(),
          unreadCount: z.number().int().optional()
        })
        .optional()
    })
  );

  const standardErrorSchema = registry.register(
    'ApiErrorEnvelope',
    z.object({
      success: z.literal(false),
      error: z.object({
        code: z.string(),
        message: z.string(),
        requestId: z.string(),
        timestamp: z.string(),
        retryAfterSeconds: z.number().int().optional(),
        details: z
          .array(
            z.object({
              field: z.string().optional(),
              code: z.string(),
              message: z.string()
            })
          )
          .optional()
      })
    })
  );

  for (const spec of OPENAPI_ROUTE_SPECS) {
    const statusCode = spec.successStatus ?? 200;
    registry.registerPath({
      method: spec.method,
      path: spec.path,
      tags: [spec.tag],
      summary: spec.summary,
      ...(spec.security ? { security: spec.security } : {}),
      request: {
        ...(spec.paramsSchema ? { params: spec.paramsSchema } : {}),
        ...(spec.querySchema ? { query: spec.querySchema } : {}),
        ...(spec.bodySchema
          ? {
              body: {
                required: true,
                content: {
                  'application/json': {
                    schema: spec.bodySchema
                  }
                }
              }
            }
          : {})
      },
      responses: {
        [statusCode]: {
          description: 'Successful API response',
          content: {
            'application/json': {
              schema: standardSuccessSchema
            }
          }
        },
        400: {
          description: 'Validation or domain input error',
          content: { 'application/json': { schema: standardErrorSchema } }
        },
        401: {
          description: 'Unauthorized or expired session',
          content: { 'application/json': { schema: standardErrorSchema } }
        },
        403: {
          description: 'Forbidden by RBAC, KYC, ban status, or TOTP guard',
          content: { 'application/json': { schema: standardErrorSchema } }
        },
        429: {
          description: 'Sliding-window rate limit exceeded',
          content: { 'application/json': { schema: standardErrorSchema } }
        }
      }
    });
  }

  const generator = new OpenApiGeneratorV31(registry.definitions);
  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Becha-Kena Hyper-Local C2C Marketplace API',
      version: '1.0.0',
      description:
        'Identity-verified Bangladeshi hyper-local C2C classifieds REST API (/api/v1). Generated directly from @becha-kena/shared Zod schemas.'
    },
    servers: [
      { url: 'http://localhost:4000', description: 'Local Development' },
      { url: 'https://api.bechakena.com', description: 'Production (Singapore ap-southeast-1)' }
    ]
  }) as unknown as Record<string, unknown>;
}
