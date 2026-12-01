import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';

import { io as createSocketClient, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getMockKycProvider, setKycProvider } from '../../src/adapters/porichoy/index.js';
import { getMockSmsAdapter, setSmsService } from '../../src/adapters/sms/index.js';
import { InMemoryStorageAdapter, setStorage } from '../../src/adapters/storage/index.js';
import { attachChatSocketServer, type AttachedSocketServer } from '../../src/api/sockets/index.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { getRedis } from '../../src/config/redis.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import {
  processListingExpiryCron,
  processListingExpiryWarningCron
} from '../../src/jobs/workers/listingExpiry.worker.js';
import { processListingModerationJob } from '../../src/jobs/workers/listingModeration.worker.js';
import { processSnapshotSyncJob } from '../../src/jobs/workers/snapshotSync.worker.js';
import { processTrustScoreRecalcJob } from '../../src/jobs/workers/trustScore.worker.js';
import {
  AdminAuditLog,
  AdminTwoFactorSecret,
  Category,
  ChatThread,
  Listing,
  ListingImage,
  Notification,
  User
} from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { generateTotpCode } from '../../src/services/admin2fa.service.js';
import {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  signAccessToken
} from '../../src/services/token.service.js';
import { decryptAesGcm } from '../../src/utils/crypto.js';
import { createLogger, logger } from '../../src/utils/logger.js';
import { buildRecoverySelfieKey } from '../../src/utils/storageKeys.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

function extractCookieValue(setCookieHeaders: string[] | undefined, name: string): string {
  if (!setCookieHeaders) {
    throw new Error(`Missing Set-Cookie headers while extracting ${name}`);
  }
  for (const header of setCookieHeaders) {
    if (header.startsWith(`${name}=`)) {
      const value = header.split(';')[0]?.slice(name.length + 1);
      if (value) return value;
    }
  }
  throw new Error(`Cookie ${name} not found in Set-Cookie headers`);
}

describe('Phase B22: End-to-End Marketplace Flows (Flows 1–7 + Zero-PII Log Audit)', () => {
  const storage = new InMemoryStorageAdapter();
  const queueProducer = new InMemoryQueueProducer();
  const app = createApp();

  let httpServer: http.Server;
  let socketServer: AttachedSocketServer;
  let socketNamespaceUrl: string;
  const openSockets: ClientSocket[] = [];

  const capturedPinoLines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, cb) {
      capturedPinoLines.push(chunk.toString());
      cb();
    }
  });
  const pinoRedactingAuditLogger = createLogger(sink);
  pinoRedactingAuditLogger.level = 'info';

  function trackSocket(client: ClientSocket): ClientSocket {
    openSockets.push(client);
    return client;
  }

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setStorage(storage);
    setQueueProducer(queueProducer);

    vi.spyOn(logger, 'info').mockImplementation(((...args: unknown[]) => {
      (pinoRedactingAuditLogger.info as (...a: unknown[]) => void)(...args);
    }) as typeof logger.info);
    vi.spyOn(logger, 'warn').mockImplementation(((...args: unknown[]) => {
      (pinoRedactingAuditLogger.warn as (...a: unknown[]) => void)(...args);
    }) as typeof logger.warn);
    vi.spyOn(logger, 'error').mockImplementation(((...args: unknown[]) => {
      (pinoRedactingAuditLogger.error as (...a: unknown[]) => void)(...args);
    }) as typeof logger.error);

    httpServer = http.createServer(app);
    socketServer = attachChatSocketServer(httpServer, { useRedisAdapter: false });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as AddressInfo;
    socketNamespaceUrl = `http://127.0.0.1:${addr.port}/chat`;
  });

  beforeEach(async () => {
    for (const s of openSockets.splice(0, openSockets.length)) {
      s.disconnect();
    }
    capturedPinoLines.length = 0;
    await clearTestDb();
    await clearTestRedis();
    storage.clear();
    queueProducer.clear();
    getMockSmsAdapter().clear();
    setSmsService(null);
    getMockKycProvider().reset();
    setKycProvider(null);
    await runSeed();
  });

  afterAll(async () => {
    for (const s of openSockets.splice(0, openSockets.length)) {
      s.disconnect();
    }
    vi.restoreAllMocks();
    await socketServer.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  async function loginViaOtp(
    phoneNumber: string,
    deviceId: string,
    intent: 'LOGIN_OR_REGISTER' | 'PHONE_MIGRATION' | 'APPEAL' = 'LOGIN_OR_REGISTER'
  ) {
    const reqRes = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber, intent });
    expect(reqRes.status).toBe(200);

    const otpCode = getMockSmsAdapter().getLastOtp(phoneNumber);
    if (!otpCode) throw new Error(`Expected OTP code for ${phoneNumber}`);

    const verifyRes = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber, otpCode });
    expect(verifyRes.status).toBe(200);

    const setCookies = verifyRes.headers['set-cookie'] as unknown as string[] | undefined;
    const accessCookie = extractCookieValue(setCookies, ACCESS_COOKIE_NAME);
    const refreshCookie = extractCookieValue(setCookies, REFRESH_COOKIE_NAME);

    return {
      userId: verifyRes.body.data.user._id as string,
      otpCode,
      accessCookie,
      refreshCookie
    };
  }

  async function prepareKycUploadKeys(accessCookie: string) {
    const urlsRes = await request(app)
      .post('/api/v1/kyc/upload-urls')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${accessCookie}`)
      .send({
        files: {
          frontMimeType: 'image/jpeg',
          backMimeType: 'image/jpeg',
          selfieMimeType: 'image/jpeg'
        }
      });
    expect(urlsRes.status).toBe(200);

    const { front, back, selfie } = urlsRes.body.data.uploads;
    await Promise.all([
      storage.putObject(config.R2_PRIVATE_BUCKET, front.storageKey, Buffer.from('front'), 'image/jpeg'),
      storage.putObject(config.R2_PRIVATE_BUCKET, back.storageKey, Buffer.from('back'), 'image/jpeg'),
      storage.putObject(config.R2_PRIVATE_BUCKET, selfie.storageKey, Buffer.from('selfie'), 'image/jpeg')
    ]);

    return {
      frontKey: front.storageKey as string,
      backKey: back.storageKey as string,
      selfieKey: selfie.storageKey as string
    };
  }

  async function createOrphanImages(sellerId: string, count = 2) {
    const items = [];
    for (let i = 0; i < count; i += 1) {
      const r2Key = `listings/${sellerId}/${crypto.randomUUID()}.webp`;
      const doc = await ListingImage.create({
        listingId: null,
        uploadedBy: sellerId,
        r2Key,
        cdnUrl: `${config.CDN_BASE_URL}/${r2Key}`,
        sortOrder: i,
        mimeType: 'image/webp',
        sizeBytes: 42_000,
        exifStripped: true,
        ocrChecked: true,
        ocrFlagged: false
      });
      items.push({
        imageId: doc._id.toString(),
        cdnUrl: doc.cdnUrl,
        r2Key: doc.r2Key,
        sortOrder: i
      });
    }
    return items;
  }

  async function enrollStaffWith2fa(
    phoneNumber: string,
    role: 'MODERATOR' | 'COMPLIANCE_OFFICER' | 'ADMIN_LEAD',
    deviceId: string
  ) {
    const staff = await User.create({
      phoneNumber,
      role,
      status: 'active',
      sellerProfile: { displayName: `Staff ${role}`, kycStatus: 'verified', isSellerVerified: true }
    });
    const token = signAccessToken({
      userId: staff._id.toString(),
      role,
      isSellerVerified: true,
      deviceId
    });

    const enrollRes = await request(app)
      .post('/api/v1/admin/2fa/enroll')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .send({});
    expect(enrollRes.status).toBe(200);

    const secretDoc = await AdminTwoFactorSecret.findOne({ userId: staff._id })
      .select('+secretEncrypted')
      .lean();
    if (!secretDoc) throw new Error('Expected AdminTwoFactorSecret document');
    const rawSecret = decryptAesGcm(secretDoc.secretEncrypted, config.TOTP_ENC_KEY);
    const code = generateTotpCode(rawSecret);

    const confirmRes = await request(app)
      .post('/api/v1/admin/2fa/confirm')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .set('X-Device-Id', deviceId)
      .send({ code });
    expect(confirmRes.status).toBe(200);
    await getRedis().del(`totp_used:${staff._id.toString()}:${code}`);

    return { staff, token, rawSecret, deviceId };
  }

  it('Flow 1 (B-01..B-05, S-03..S-05): guest search -> PDP -> OTP login -> phone reveal -> live chat + scam warning -> offer -> accept -> mark sold -> buyer confirm -> review -> trust & snapshot sync + zero PII in logs', async () => {
    const sellerPhone = '+8801711009901';
    const buyerPhone = '+8801811009902';
    const sellerNid = '1993269001122';

    // Seed verified seller with 2 active listings so snapshot sync can be verified on the remaining active ad
    const sellerAuth = await loginViaOtp(sellerPhone, 'dev-flow1-seller');
    const sellerKeys = await prepareKycUploadKeys(sellerAuth.accessCookie);
    const kycRes = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerAuth.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: sellerNid,
        fullName: 'Arifur Rahman',
        dob: '1993-06-15',
        storageKeys: sellerKeys
      });
    expect(kycRes.status).toBe(200);
    expect(kycRes.body.data.status).toBe('verified');

    // Refresh cookie so access token carries isSellerVerified: true
    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${sellerAuth.refreshCookie}`);
    expect(refreshed.status).toBe(200);
    const sellerCookie = extractCookieValue(
      refreshed.headers['set-cookie'] as unknown as string[] | undefined,
      ACCESS_COOKIE_NAME
    );

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    if (!mobiles) throw new Error('Expected mobiles-tablets category');

    const [imgsA, imgsB] = await Promise.all([
      createOrphanImages(sellerAuth.userId, 2),
      createOrphanImages(sellerAuth.userId, 2)
    ]);

    const listing1Res = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .set('X-Device-Id', 'dev-flow1-seller')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles._id.toString(),
        title: 'Samsung Galaxy S23 Ultra 256GB Green',
        description: 'Spotless flagship phone with box and original 45W charger in Gulshan.',
        condition: 'used_like_new',
        price: 60000,
        isNegotiable: true,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
        attributes: { brand: 'Samsung' },
        images: imgsA
      });
    expect(listing1Res.status).toBe(201);
    const listingId = listing1Res.body.data._id as string;

    const listing2Res = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .set('X-Device-Id', 'dev-flow1-seller')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles._id.toString(),
        title: 'Apple AirPods Pro 2nd Gen USB-C',
        description: 'Authentic ANC earbuds under official warranty, lightly used.',
        condition: 'used_like_new',
        price: 21000,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
        attributes: { brand: 'Apple' },
        images: imgsB
      });
    expect(listing2Res.status).toBe(201);
    const secondListingId = listing2Res.body.data._id as string;

    // 1. Guest searches nearby listings
    const searchRes = await request(app).get(
      '/api/v1/listings?lat=23.7925&lng=90.4125&radiusKm=10&q=Galaxy'
    );
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.some((l: { _id: string }) => l._id === listingId)).toBe(true);
    expect(JSON.stringify(searchRes.body)).not.toContain(sellerPhone);

    // 2. Guest views PDP -> phone is strictly masked
    const pdpRes = await request(app).get(`/api/v1/listings/${listingId}`);
    expect(pdpRes.status).toBe(200);
    expect(pdpRes.body.data.maskedPhone).toBe('+88017XX-XXXXXX');
    expect(JSON.stringify(pdpRes.body)).not.toContain(sellerPhone);

    // 3. Buyer logs in via OTP & executes Click-to-Reveal
    const buyerAuth = await loginViaOtp(buyerPhone, 'dev-flow1-buyer');
    const reveal1 = await request(app)
      .post(`/api/v1/listings/${listingId}/reveal-phone`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAuth.accessCookie}`)
      .set('X-Device-Id', 'dev-flow1-buyer')
      .send({});
    expect(reveal1.status).toBe(200);
    expect(reveal1.body.data.contactPhone).toBe(sellerPhone);
    expect(reveal1.body.data.isRepeatRevealFree).toBe(false);
    expect(reveal1.body.data.remainingHourlyQuota).toBe(4);

    // Repeat reveal within 7 days is free
    const reveal2 = await request(app)
      .post(`/api/v1/listings/${listingId}/reveal-phone`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAuth.accessCookie}`)
      .set('X-Device-Id', 'dev-flow1-buyer')
      .send({});
    expect(reveal2.status).toBe(200);
    expect(reveal2.body.data.isRepeatRevealFree).toBe(true);
    expect(reveal2.body.data.remainingHourlyQuota).toBe(4);

    // 4. Open chat thread + exchange live Socket.io message flagged with SCAM_WARNING
    const threadRes = await request(app)
      .post('/api/v1/chats/threads')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAuth.accessCookie}`)
      .send({ listingId });
    expect(threadRes.status).toBe(201);
    const threadId = threadRes.body.data._id as string;

    const buyerSocket = trackSocket(
      createSocketClient(socketNamespaceUrl, {
        extraHeaders: { Cookie: `${ACCESS_COOKIE_NAME}=${buyerAuth.accessCookie}` },
        transports: ['websocket']
      })
    );
    const sellerSocket = trackSocket(
      createSocketClient(socketNamespaceUrl, {
        extraHeaders: { Cookie: `${ACCESS_COOKIE_NAME}=${sellerCookie}` },
        transports: ['websocket']
      })
    );

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        buyerSocket.once('connect', () => resolve());
        buyerSocket.once('connect_error', reject);
      }),
      new Promise<void>((resolve, reject) => {
        sellerSocket.once('connect', () => resolve());
        sellerSocket.once('connect_error', reject);
      })
    ]);

    await Promise.all([
      new Promise<void>((resolve) => {
        buyerSocket.emit('join_thread', { threadId }, () => resolve());
      }),
      new Promise<void>((resolve) => {
        sellerSocket.emit('join_thread', { threadId }, () => resolve());
      })
    ]);

    const sellerReceivedPromise = new Promise<{ moderationFlag: string }>((resolve) => {
      sellerSocket.once('new_message', (payload: { moderationFlag: string }) => resolve(payload));
    });

    const scamAck = await new Promise<{ success: boolean; data?: { moderationFlag: string } }>(
      (resolve) => {
        buyerSocket.emit(
          'send_message',
          {
            threadId,
            clientMessageId: crypto.randomUUID(),
            type: 'TEXT',
            body: 'Bhai age bKash e advance dite hobe naki?'
          },
          (ack: { success: boolean; data?: { moderationFlag: string } }) => resolve(ack)
        );
      }
    );
    expect(scamAck.success).toBe(true);
    expect(scamAck.data?.moderationFlag).toBe('SCAM_WARNING');
    const sellerReceived = await sellerReceivedPromise;
    expect(sellerReceived.moderationFlag).toBe('SCAM_WARNING');

    // 5. Buyer proposes formal OFFER (56,000 BDT) -> Seller accepts -> Listing becomes reserved
    const offerRes = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAuth.accessCookie}`)
      .send({
        clientMessageId: crypto.randomUUID(),
        type: 'OFFER',
        body: 'Can meet today at 56,000 BDT cash',
        offerAmount: 56000
      });
    expect(offerRes.status).toBe(201);
    const offerId = offerRes.body.data.currentOffer.offerId as string;

    const acceptRes = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/offers/${offerId}/respond`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .send({ action: 'ACCEPT', expectedListingVersion: 0 });
    expect(acceptRes.status).toBe(200);

    const reservedListing = await Listing.findById(listingId).lean();
    expect(reservedListing?.status).toBe('reserved');

    // 6. Seller marks sold -> Buyer confirms purchase -> Buyer leaves 5-star review
    const markSoldRes = await request(app)
      .post(`/api/v1/listings/${listingId}/mark-sold`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .send({ buyerId: buyerAuth.userId, finalPriceBDT: 56000 });
    expect(markSoldRes.status).toBe(200);
    expect(markSoldRes.body.data.status).toBe('sold');
    expect(markSoldRes.body.data.activeListingCount).toBe(1);

    const lockedThread = await ChatThread.findById(threadId).lean();
    expect(lockedThread?.isLocked).toBe(true);
    expect(lockedThread?.lockReason).toBe('ITEM_SOLD');

    const confirmRes = await request(app)
      .post(`/api/v1/listings/${listingId}/confirm-purchase`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAuth.accessCookie}`)
      .send({ confirmed: true });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.data.canSubmitReview).toBe(true);

    const reviewRes = await request(app)
      .post(`/api/v1/listings/${listingId}/reviews`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAuth.accessCookie}`)
      .send({
        rating: 5,
        comment: 'Genuine seller in Gulshan, phone matched description 100%!'
      });
    expect(reviewRes.status).toBe(201);

    // 7. Run Trust Score + Snapshot Sync workers -> verify seller trustScore (0.5 on 1st deal) propagated to active listing #2
    const trustScore = await processTrustScoreRecalcJob(sellerAuth.userId);
    expect(trustScore).toBe(0.5);
    await processSnapshotSyncJob(sellerAuth.userId);

    const secondListingAfterSync = await Listing.findById(secondListingId).lean();
    expect(secondListingAfterSync?.sellerSnapshot.trustScore).toBe(0.5);

    // 8. Zero-PII Pino Log Audit across entire Flow 1
    expect(capturedPinoLines.length).toBeGreaterThan(10);
    const fullLogOutput = capturedPinoLines.join('\n');
    expect(fullLogOutput).not.toContain(sellerPhone);
    expect(fullLogOutput).not.toContain(buyerPhone);
    expect(fullLogOutput).not.toContain(sellerNid);
    expect(fullLogOutput).not.toContain(sellerAuth.otpCode);
    expect(fullLogOutput).not.toContain(buyerAuth.otpCode);
    expect(fullLogOutput).not.toContain(sellerCookie);
    expect(fullLogOutput).not.toContain(buyerAuth.accessCookie);
    expect(fullLogOutput).not.toContain('X-Amz-Signature=');
  });

  it('Flow 2 (S-01..S-04, FR-LST-01..04): buyer -> adult KYC -> 5 listings -> 6th rejected -> >30% price edit triggers under_review -> worker approves -> delete frees quota', async () => {
    const sellerAuth = await loginViaOtp('+8801712000011', 'dev-flow2');
    const keys = await prepareKycUploadKeys(sellerAuth.accessCookie);
    const kycRes = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerAuth.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: '1992269554433',
        fullName: 'Nusrat Jahan',
        dob: '1992-08-20',
        storageKeys: keys
      });
    expect(kycRes.status).toBe(200);

    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${sellerAuth.refreshCookie}`);
    const sellerCookie = extractCookieValue(
      refreshed.headers['set-cookie'] as unknown as string[] | undefined,
      ACCESS_COOKIE_NAME
    );

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    if (!mobiles) throw new Error('Expected mobiles-tablets category');

    const createdIds: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const imgs = await createOrphanImages(sellerAuth.userId, 2);
      const res = await request(app)
        .post('/api/v1/listings')
        .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
        .set('X-Device-Id', 'dev-flow2')
        .set('Idempotency-Key', crypto.randomUUID())
        .send({
          categoryId: mobiles._id.toString(),
          title: `Verified Seller Listing Item #${i}`,
          description: 'Clean smartphone listing created inside 5-ad free seller quota.',
          condition: 'used_good',
          price: 20000,
          address: { division: 'Dhaka', district: 'Dhaka', thana: 'Dhanmondi' },
          attributes: { brand: 'Xiaomi' },
          images: imgs
        });
      expect(res.status).toBe(201);
      createdIds.push(res.body.data._id as string);
    }

    // 6th listing rejected with 422 QUOTA_EXCEEDED
    const imgs6 = await createOrphanImages(sellerAuth.userId, 2);
    const sixthRejected = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .set('X-Device-Id', 'dev-flow2')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles._id.toString(),
        title: 'Sixth Listing Exceeding Quota',
        description: 'Should be rejected because seller already has 5 active listings.',
        condition: 'used_good',
        price: 18000,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Dhanmondi' },
        attributes: { brand: 'Xiaomi' },
        images: imgs6
      });
    expect(sixthRejected.status).toBe(422);
    expect(sixthRejected.body.error.code).toBe('QUOTA_EXCEEDED');

    // Edit #1 price >30% (20,000 -> 30,000 = +50%) -> status becomes under_review
    const firstId = createdIds[0];
    const lastId = createdIds[4];
    if (!firstId || !lastId) throw new Error('Expected 5 created listing IDs');

    const editRes = await request(app)
      .patch(`/api/v1/listings/${firstId}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .send({ price: 30000 });
    expect(editRes.status).toBe(200);
    expect(editRes.body.data.status).toBe('under_review');
    expect(
      queueProducer.jobs.some((j) => j.queueName === QUEUE_NAMES.LISTING_MODERATION)
    ).toBe(true);

    // Moderation worker inspects clean listing and auto-approves back to active
    await processListingModerationJob(firstId);
    const afterMod = await Listing.findById(firstId).lean();
    expect(afterMod?.status).toBe('active');

    // Delete listing #5 -> frees quota slot -> 6th listing now succeeds!
    const delRes = await request(app)
      .delete(`/api/v1/listings/${lastId}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`);
    expect(delRes.status).toBe(200);

    const sixthAllowed = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .set('X-Device-Id', 'dev-flow2')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles._id.toString(),
        title: 'Sixth Listing After Quota Freed',
        description: 'Now succeeds cleanly because deleting listing #5 freed one slot.',
        condition: 'used_good',
        price: 18000,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Dhanmondi' },
        attributes: { brand: 'Xiaomi' },
        images: imgs6
      });
    expect(sixthAllowed.status).toBe(201);
  });

  it('Flow 3 (S-02, FR-KYC-01): minor guardian KYC -> 2 minors approved -> 3rd rejected -> minor #1 upgrades to adult -> 3rd minor approved', async () => {
    const m1 = await loginViaOtp('+8801713000001', 'dev-m1');
    const m2 = await loginViaOtp('+8801713000002', 'dev-m2');
    const m3 = await loginViaOtp('+8801713000003', 'dev-m3');
    const guardianNid = '4445556661';

    const [k1, k2, k3] = await Promise.all([
      prepareKycUploadKeys(m1.accessCookie),
      prepareKycUploadKeys(m2.accessCookie),
      prepareKycUploadKeys(m3.accessCookie)
    ]);

    const r1 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${m1.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Kamrul Hasan',
        dob: '1974-03-10',
        sellerDob: '2010-04-01',
        guardianName: 'Kamrul Hasan',
        guardianRelationship: 'FATHER',
        storageKeys: k1
      });
    expect(r1.status).toBe(200);

    const r2 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${m2.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Kamrul Hasan',
        dob: '1974-03-10',
        sellerDob: '2011-09-12',
        guardianName: 'Kamrul Hasan',
        guardianRelationship: 'FATHER',
        storageKeys: k2
      });
    expect(r2.status).toBe(200);

    // 3rd minor blocked by 2-minor-per-guardian limit
    const r3Fail = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${m3.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Kamrul Hasan',
        dob: '1974-03-10',
        sellerDob: '2012-11-20',
        guardianName: 'Kamrul Hasan',
        guardianRelationship: 'FATHER',
        storageKeys: k3
      });
    expect(r3Fail.status).toBe(422);
    expect(r3Fail.body.error.code).toBe('GUARDIAN_MINOR_LIMIT_REACHED');

    // Minor #1 refreshes token & upgrades to own Adult Smart NID
    const m1Refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${m1.refreshCookie}`);
    const m1SellerCookie = extractCookieValue(
      m1Refreshed.headers['set-cookie'] as unknown as string[] | undefined,
      ACCESS_COOKIE_NAME
    );

    const upgKeys = await prepareKycUploadKeys(m1SellerCookie);
    const upgRes = await request(app)
      .post('/api/v1/kyc/upgrade-adult')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${m1SellerCookie}`)
      .send({
        nidNumber: '2006998871',
        fullName: 'Rafiul Hasan',
        dob: '2005-02-01',
        storageKeys: upgKeys
      });
    expect(upgRes.status).toBe(200);
    expect(upgRes.body.data.detachedFromGuardian).toBe(true);

    // Minor #3 now succeeds
    const r3Ok = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${m3.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Kamrul Hasan',
        dob: '1974-03-10',
        sellerDob: '2012-11-20',
        guardianName: 'Kamrul Hasan',
        guardianRelationship: 'FATHER',
        storageKeys: k3
      });
    expect(r3Ok.status).toBe(200);
    expect(r3Ok.body.data.status).toBe('verified');
  });

  it('Flow 4 (S-02, FR-KYC-03, PERM-03): borderline KYC enters manual_review -> Compliance Officer inspects queue & approves', async () => {
    const applicant = await loginViaOtp('+8801714000001', 'dev-flow4-user');
    const comp = await enrollStaffWith2fa('+8801714000099', 'COMPLIANCE_OFFICER', 'dev-flow4-comp');

    getMockKycProvider().faceScores.set('mock-nid-7778889991', 64);

    const keys = await prepareKycUploadKeys(applicant.accessCookie);
    const submitRes = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${applicant.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: '7778889991',
        fullName: 'Farhana Akter',
        dob: '1996-07-11',
        storageKeys: keys
      });
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.data.status).toBe('manual_review');

    const queueRes = await request(app)
      .get('/api/v1/admin/kyc-queue')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${comp.token}`)
      .set('X-Device-Id', comp.deviceId);
    expect(queueRes.status).toBe(200);
    expect(queueRes.body.data).toHaveLength(1);
    const kycId = queueRes.body.data[0]._id as string;
    expect(queueRes.body.data[0].signedUrls.frontUrl).toBeTruthy();

    const approveRes = await request(app)
      .post(`/api/v1/admin/kyc/${kycId}/decision`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${comp.token}`)
      .set('X-Device-Id', comp.deviceId)
      .send({
        decision: 'APPROVE',
        reviewNote: 'Lighting caused borderline score; NID portrait matches live selfie clearly.'
      });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.status).toBe('verified');

    const updatedApplicant = await User.findById(applicant.userId).lean();
    expect(updatedApplicant?.sellerProfile?.isSellerVerified).toBe(true);

    const audits = (await AdminAuditLog.find({}).lean()).map((a) => a.action);
    expect(audits).toEqual(expect.arrayContaining(['ADMIN_KYC_VIEW', 'KYC_MANUAL_APPROVE']));
  });

  it('Flow 5 (B-03, FR-MOD-02, PERM-05): report -> moderator takedown -> Admin Lead TOTP ban -> live socket revoked -> NID blocked from re-KYC -> OTP appeal -> Compliance reinstates', async () => {
    const sellerPhone = '+8801715000001';
    const buyerPhone = '+8801815000002';
    const altPhone = '+8801915000003';
    const sellerNid = '6665554441';

    getMockKycProvider().nidCanonicalMap.set(sellerNid, sellerNid);

    const seller = await loginViaOtp(sellerPhone, 'dev-flow5-seller');
    const sellerKeys = await prepareKycUploadKeys(seller.accessCookie);
    await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${seller.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: sellerNid,
        fullName: 'Suspect Seller',
        dob: '1991-05-05',
        storageKeys: sellerKeys
      });

    const sellerRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${seller.refreshCookie}`);
    const sellerCookie = extractCookieValue(
      sellerRefresh.headers['set-cookie'] as unknown as string[] | undefined,
      ACCESS_COOKIE_NAME
    );

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    if (!mobiles) throw new Error('Expected mobiles-tablets category');
    const imgs = await createOrphanImages(seller.userId, 2);

    const listingRes = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .set('X-Device-Id', 'dev-flow5-seller')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles._id.toString(),
        title: 'Suspicious Cheap iPhone 15 Pro Max',
        description: 'Suspicious listing used to test report takedown and global kill switch.',
        condition: 'new',
        price: 35000,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Uttara' },
        attributes: { brand: 'Apple' },
        images: imgs
      });
    expect(listingRes.status).toBe(201);
    const listingId = listingRes.body.data._id as string;

    const buyer = await loginViaOtp(buyerPhone, 'dev-flow5-buyer');
    const mod = await enrollStaffWith2fa('+8801715000091', 'MODERATOR', 'dev-flow5-mod');
    const comp = await enrollStaffWith2fa('+8801715000092', 'COMPLIANCE_OFFICER', 'dev-flow5-comp');
    const lead = await enrollStaffWith2fa('+8801715000093', 'ADMIN_LEAD', 'dev-flow5-lead');

    // 1. Buyer reports listing -> Moderator takes down listing
    const reportRes = await request(app)
      .post('/api/v1/reports')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyer.accessCookie}`)
      .send({
        targetType: 'LISTING',
        targetId: listingId,
        reason: 'SCAM_ADVANCE_PAYMENT',
        description: 'Demanding advance courier money before showing item.'
      });
    expect(reportRes.status).toBe(201);
    const reportId = reportRes.body.data.reportId as string;

    const modAction = await request(app)
      .patch(`/api/v1/admin/reports/${reportId}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${mod.token}`)
      .set('X-Device-Id', mod.deviceId)
      .send({
        status: 'resolved',
        actionTaken: 'REMOVE_LISTING_AND_WARN_USER',
        resolutionNote: 'Confirmed scam pricing pattern; removing listing and escalating user.'
      });
    expect(modAction.status).toBe(200);
    expect((await Listing.findById(listingId).lean())?.status).toBe('deleted');

    // 2. Seller has active Socket.io connection -> Admin Lead bans with TOTP -> socket receives connection_revoked & disconnects
    const liveSellerSocket = trackSocket(
      createSocketClient(socketNamespaceUrl, {
        extraHeaders: { Cookie: `${ACCESS_COOKIE_NAME}=${sellerCookie}` },
        transports: ['websocket']
      })
    );
    await new Promise<void>((resolve, reject) => {
      liveSellerSocket.once('connect', () => resolve());
      liveSellerSocket.once('connect_error', reject);
    });

    const revokedEventPromise = new Promise<{ code: string }>((resolve) => {
      liveSellerSocket.once('connection_revoked', (payload: { code: string }) => resolve(payload));
    });
    const disconnectPromise = new Promise<void>((resolve) => {
      liveSellerSocket.once('disconnect', () => resolve());
    });

    const totp = generateTotpCode(lead.rawSecret);
    const banRes = await request(app)
      .post(`/api/v1/admin/users/${seller.userId}/ban`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${lead.token}`)
      .set('X-Device-Id', lead.deviceId)
      .set('X-Admin-TOTP', totp)
      .send({
        banReason: 'CONFIRMED_ADVANCE_FEE_FRAUD',
        blacklistCanonicalNid: true,
        blacklistDeviceIds: true,
        internalEvidenceNote: 'Global kill switch test.'
      });
    expect(banRes.status).toBe(200);

    const revokedPayload = await revokedEventPromise;
    expect(revokedPayload.code).toBe('ACCOUNT_SUSPENDED_OR_BANNED');
    await disconnectPromise;

    // 3. Different phone number tries to register same NID -> 403 ACCOUNT_SUSPENDED_OR_BANNED
    const altUser = await loginViaOtp(altPhone, 'dev-flow5-alt');
    const altKeys = await prepareKycUploadKeys(altUser.accessCookie);
    const blockedReKyc = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${altUser.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: sellerNid,
        fullName: 'Suspect Seller Alt SIM',
        dob: '1991-05-05',
        storageKeys: altKeys
      });
    expect(blockedReKyc.status).toBe(403);
    expect(blockedReKyc.body.error.code).toBe('ACCOUNT_SUSPENDED_OR_BANNED');

    // 4. Banned seller submits OTP-verified appeal -> Compliance approves -> account restored
    await getRedis().srem('blacklisted_devices', 'dev-flow5-appeal');
    const appealOtpReq = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', 'dev-flow5-appeal')
      .send({ phoneNumber: sellerPhone, intent: 'APPEAL' });
    expect(appealOtpReq.status).toBe(200);
    const appealOtp = getMockSmsAdapter().getLastOtp(sellerPhone);
    if (!appealOtp) throw new Error('Expected appeal OTP');

    const appealRes = await request(app)
      .post('/api/v1/appeals')
      .set('X-Turnstile-Token', 'test-pass')
      .send({
        phoneNumber: sellerPhone,
        otpCode: appealOtp,
        appealReason: 'My phone was stolen; attaching official police GD report for verification.',
        contactEmailOrPhone: sellerPhone
      });
    expect(appealRes.status).toBe(201);
    const appealId = appealRes.body.data.appealId as string;

    const reinstateRes = await request(app)
      .post(`/api/v1/admin/appeals/${appealId}/decision`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${comp.token}`)
      .set('X-Device-Id', comp.deviceId)
      .send({
        decision: 'APPROVE',
        reviewNote: 'Police GD confirmed; restoring account and clearing blacklists.'
      });
    expect(reinstateRes.status).toBe(200);
    expect(reinstateRes.body.data.userReinstated).toBe(true);

    const restoredUser = await User.findById(seller.userId).lean();
    expect(restoredUser?.status).toBe('active');
    expect(await getRedis().sismember('banned_users', seller.userId)).toBe(0);
  });

  it('Flow 6 (S-01, FR-AUTH-03): phone migration after SIM loss preserves verified identity & trustScore and revokes old sessions', async () => {
    const oldPhone = '+8801716000001';
    const newPhone = '+8801816000002';
    const nid = '1994269778899';
    const canonicalNid = '2697788990';
    getMockKycProvider().nidCanonicalMap.set(nid, canonicalNid);

    const originalSeller = await loginViaOtp(oldPhone, 'dev-flow6-old');
    const keys = await prepareKycUploadKeys(originalSeller.accessCookie);
    const kycRes = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${originalSeller.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: nid,
        fullName: 'Mehedi Hasan',
        dob: '1994-12-01',
        storageKeys: keys
      });
    expect(kycRes.status).toBe(200);
    await User.updateOne({ _id: originalSeller.userId }, { $set: { trustScore: 4.8 } });

    // Seller logs in on new SIM with intent PHONE_MIGRATION
    const newSimAuth = await loginViaOtp(newPhone, 'dev-flow6-new', 'PHONE_MIGRATION');
    const recoverySelfieKey = buildRecoverySelfieKey(newSimAuth.userId);
    await storage.putObject(
      config.R2_PRIVATE_BUCKET,
      recoverySelfieKey,
      Buffer.from('live-selfie'),
      'image/jpeg'
    );

    const migrateRes = await request(app)
      .post('/api/v1/auth/phone-migration')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${newSimAuth.accessCookie}`)
      .set('X-Device-Id', 'dev-flow6-new')
      .send({
        oldPhoneNumber: oldPhone,
        nidNumber: nid,
        dob: '1994-12-01',
        selfieKey: recoverySelfieKey
      });
    expect(migrateRes.status).toBe(200);
    expect(migrateRes.body.data.migratedUserId).toBe(originalSeller.userId);
    expect(migrateRes.body.data.newPhoneNumber).toBe(newPhone);

    // Old refresh token is invalidated
    const oldRefreshAttempt = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${originalSeller.refreshCookie}`);
    expect(oldRefreshAttempt.status).toBe(401);

    const migratedUser = await User.findById(originalSeller.userId).lean();
    expect(migratedUser?.phoneNumber).toBe(newPhone);
    expect(migratedUser?.trustScore).toBe(4.8);
  });

  it('Flow 7 (S-04, FR-LST-05): Day-27 expiry warning -> Day-30 auto-expiry frees quota -> 1-click renewal restores active listing', async () => {
    const seller = await loginViaOtp('+8801717000001', 'dev-flow7');
    const keys = await prepareKycUploadKeys(seller.accessCookie);
    await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${seller.accessCookie}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: '1990269112233',
        fullName: 'Sadia Islam',
        dob: '1990-10-10',
        storageKeys: keys
      });

    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${seller.refreshCookie}`);
    const sellerCookie = extractCookieValue(
      refreshed.headers['set-cookie'] as unknown as string[] | undefined,
      ACCESS_COOKIE_NAME
    );

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    if (!mobiles) throw new Error('Expected mobiles-tablets category');
    const imgs = await createOrphanImages(seller.userId, 2);

    const createRes = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`)
      .set('X-Device-Id', 'dev-flow7')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles._id.toString(),
        title: 'iPad Air M2 Wi-Fi 128GB Blue',
        description: 'Barely used tablet with Apple Pencil Pro in Banani.',
        condition: 'used_like_new',
        price: 68000,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Banani' },
        attributes: { brand: 'Apple' },
        images: imgs
      });
    expect(createRes.status).toBe(201);
    const listingId = createRes.body.data._id as string;

    // Simulate Day 28 (48h remaining) -> warning cron emits LISTING_EXPIRING once
    await Listing.updateOne(
      { _id: listingId },
      { $set: { expiresAt: new Date(Date.now() + 48 * 3600 * 1000) } }
    );
    const warnResult = await processListingExpiryWarningCron();
    expect(warnResult.warnedCount).toBe(1);
    const expNotif = await Notification.findOne({
      userId: seller.userId,
      type: 'LISTING_EXPIRING'
    }).lean();
    expect(expNotif).not.toBeNull();

    // Simulate Day 31 (past due) -> expiry cron marks expired & decrements activeListingCount (1 -> 0)
    await Listing.updateOne(
      { _id: listingId },
      { $set: { expiresAt: new Date(Date.now() - 3600 * 1000) } }
    );
    const expResult = await processListingExpiryCron();
    expect(expResult.expiredCount).toBe(1);

    expect((await Listing.findById(listingId).lean())?.status).toBe('expired');
    expect((await User.findById(seller.userId).lean())?.activeListingCount).toBe(0);

    // 1-click renew restores listing to active for +30 days and re-consumes quota slot (0 -> 1)
    const renewRes = await request(app)
      .post(`/api/v1/listings/${listingId}/renew`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerCookie}`);
    expect(renewRes.status).toBe(200);
    expect(renewRes.body.data.status).toBe('active');
    expect((await User.findById(seller.userId).lean())?.activeListingCount).toBe(1);
  });
});
