import { Writable } from 'node:stream';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getMockKycProvider, setKycProvider } from '../../src/adapters/porichoy/index.js';
import {
  FailoverSmsService,
  getMockSmsAdapter,
  setSmsService,
  type SmsProvider
} from '../../src/adapters/sms/index.js';
import { InMemoryStorageAdapter, setStorage } from '../../src/adapters/storage/index.js';
import { guards } from '../../src/api/middlewares/auth.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { IdentityVerification, Notification, User } from '../../src/models/index.js';
import { ACCESS_COOKIE_NAME, REFRESH_COOKIE_NAME } from '../../src/services/token.service.js';
import { hashPin, hmacSha256 } from '../../src/utils/crypto.js';
import { logger } from '../../src/utils/logger.js';
import { buildRecoverySelfieKey } from '../../src/utils/storageKeys.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

function extractCookieValue(setCookieHeaders: string[] | undefined, name: string): string | null {
  if (!setCookieHeaders) return null;
  for (const header of setCookieHeaders) {
    if (header.startsWith(`${name}=`)) {
      return header.split(';')[0]?.slice(name.length + 1) ?? null;
    }
  }
  return null;
}

describe('Phase B05: Auth Domain (OTP, Sessions, PIN, Phone Migration)', () => {
  const storage = new InMemoryStorageAdapter();
  const app = createApp({
    registerExtraRoutes(router) {
      router.get('/__test/auth-check', ...guards.user, (req, res) => {
        res.json({ success: true, data: { userId: req.user?.id } });
      });
      router.get('/__test/seller-pin-check', ...guards.verifiedSeller, (req, res) => {
        res.json({ success: true, data: { sellerId: req.user?.id } });
      });
    }
  });

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setStorage(storage);
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    storage.clear();
    getMockSmsAdapter().clear();
    setSmsService(null);
    getMockKycProvider().reset();
    setKycProvider(null);
  });

  afterAll(async () => {
    teardownTestRedis();
    await disconnectTestDb();
  });

  it('completes happy-path OTP request -> verify -> cookies -> refresh -> logout without logging secrets', async () => {
    const logLines: string[] = [];
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(((...args: unknown[]) => {
      logLines.push(JSON.stringify(args));
    }) as typeof logger.info);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(((...args: unknown[]) => {
      logLines.push(JSON.stringify(args));
    }) as typeof logger.warn);

    const streamCheck = new Writable({
      write(_c, _e, cb) {
        cb();
      }
    });
    expect(streamCheck).toBeDefined();

    const phone = '+8801711223344';
    const deviceId = 'device-happy-01';

    const reqRes = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone, intent: 'LOGIN_OR_REGISTER' });

    expect(reqRes.status).toBe(200);
    expect(reqRes.body.data.expiresInSeconds).toBe(180);
    expect(reqRes.body.data.resendCooldownSeconds).toBe(60);

    const otp = getMockSmsAdapter().getLastOtp(phone);
    expect(otp).toMatch(/^\d{6}$/);

    const verifyRes = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone, otpCode: otp });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.isNewUser).toBe(true);
    expect(verifyRes.body.data.requiresPinVerification).toBe(false);
    expect(verifyRes.body.data.nextRoute).toBe('/');
    expect(verifyRes.body.data.user.role).toBe('USER');
    expect(verifyRes.body.data.user.trustScore).toBe(0);

    const setCookies = verifyRes.headers['set-cookie'] as unknown as string[];
    const accessCookie = extractCookieValue(setCookies, ACCESS_COOKIE_NAME);
    const refreshCookie = extractCookieValue(setCookies, REFRESH_COOKIE_NAME);
    expect(accessCookie).toBeTruthy();
    expect(refreshCookie).toBeTruthy();

    const authed = await request(app)
      .get('/api/v1/__test/auth-check')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${accessCookie}`);
    expect(authed.status).toBe(200);

    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${refreshCookie}`);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.expiresInSeconds).toBe(900);

    const newCookies = refreshed.headers['set-cookie'] as unknown as string[];
    const newAccess = extractCookieValue(newCookies, ACCESS_COOKIE_NAME);
    const newRefresh = extractCookieValue(newCookies, REFRESH_COOKIE_NAME);
    expect(newRefresh).not.toBe(refreshCookie);

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${newAccess}; ${REFRESH_COOKIE_NAME}=${newRefresh}`)
      .send({ allDevices: false });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body.data.loggedOut).toBe(true);

    // Ensure refresh token was actually revoked
    const afterLogoutRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${newRefresh}`);
    expect(afterLogoutRefresh.status).toBe(401);

    // Assert NO OTP or tokens appeared in logs
    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).not.toContain(otp as string);
    expect(joinedLogs).not.toContain(accessCookie as string);
    expect(joinedLogs).not.toContain(refreshCookie as string);

    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('locks OTP after 3 wrong attempts and enforces 60s resend cooldown', async () => {
    const phone = '+8801811223344';
    const deviceId = 'device-lock-01';

    await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone });

    // Immediate resend hits 60s cooldown
    const cooldownRes = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone });
    expect(cooldownRes.status).toBe(429);

    const realOtp = getMockSmsAdapter().getLastOtp(phone);
    const wrongOtp = realOtp === '000000' ? '111111' : '000000';

    const a1 = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone, otpCode: wrongOtp });
    expect(a1.status).toBe(400);
    expect(a1.body.error.code).toBe('OTP_INVALID_OR_EXPIRED');
    expect(a1.body.error.details[0].remainingAttempts).toBe(2);

    const a2 = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone, otpCode: wrongOtp });
    expect(a2.body.error.details[0].remainingAttempts).toBe(1);

    const a3 = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone, otpCode: wrongOtp });
    expect(a3.body.error.details[0].remainingAttempts).toBe(0);

    // Correct OTP now fails because verification is locked for 1 hour
    const lockedVerify = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', deviceId)
      .send({ phoneNumber: phone, otpCode: realOtp });
    expect(lockedVerify.status).toBe(400);
    expect(lockedVerify.body.error.details[0].code).toBe('OTP_LOCKED');
  });

  it('blocks banned users from logging in via OTP', async () => {
    const phone = '+8801911223344';
    await User.create({
      phoneNumber: phone,
      status: 'banned',
      banReason: 'SCAM'
    });

    await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', 'dev-ban-1')
      .send({ phoneNumber: phone });

    const otp = getMockSmsAdapter().getLastOtp(phone);
    const res = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', 'dev-ban-1')
      .send({ phoneNumber: phone, otpCode: otp });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED_OR_BANNED');
  });

  it('requires PIN verification for dormant (>180d) verified sellers logging in from a new device (FR-AUTH-02)', async () => {
    const phone = '+8801611223344';
    const pinHash = await hashPin('482910');
    const oldDate = new Date(Date.now() - 185 * 24 * 60 * 60 * 1000);

    const user = await User.create({
      phoneNumber: phone,
      accountPinHash: pinHash,
      deviceIds: ['old-trusted-device'],
      lastActiveAt: oldDate,
      sellerProfile: {
        displayName: 'Dormant Seller',
        kycStatus: 'verified',
        isSellerVerified: true
      }
    });

    await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', 'brand-new-device')
      .send({ phoneNumber: phone });

    const otp = getMockSmsAdapter().getLastOtp(phone);
    const loginRes = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', 'brand-new-device')
      .send({ phoneNumber: phone, otpCode: otp });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.requiresPinVerification).toBe(true);
    expect(loginRes.body.data.nextRoute).toBe('/auth/verify-pin');

    const alerts = await Notification.find({ userId: user._id, type: 'SECURITY_ALERT' }).lean();
    expect(alerts).toHaveLength(1);

    const setCookies = loginRes.headers['set-cookie'] as unknown as string[];
    const accessCookie = extractCookieValue(setCookies, ACCESS_COOKIE_NAME);

    // Seller routes blocked until PIN verified
    const blockedSeller = await request(app)
      .get('/api/v1/__test/seller-pin-check')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${accessCookie}`);
    expect(blockedSeller.status).toBe(401);
    expect(blockedSeller.body.error.code).toBe('PIN_VERIFICATION_REQUIRED');

    // Verify PIN unlocks access
    const pinRes = await request(app)
      .post('/api/v1/auth/pin/verify')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${accessCookie}`)
      .set('X-Device-Id', 'brand-new-device')
      .send({ pin: '482910' });
    expect(pinRes.status).toBe(200);
    expect(pinRes.body.data.deviceTrusted).toBe(true);

    const allowedSeller = await request(app)
      .get('/api/v1/__test/seller-pin-check')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${accessCookie}`);
    expect(allowedSeller.status).toBe(200);
  });

  it('executes phone migration on matching NID + selfie and revokes old sessions (FR-AUTH-03)', async () => {
    const oldPhone = '+8801811998877';
    const newPhone = '+8801711998877';
    const nid = '1995269123456';
    const canonical = '2691234560';

    getMockKycProvider().nidCanonicalMap.set(nid, canonical);

    const oldSeller = await User.create({
      phoneNumber: oldPhone,
      trustScore: 4.9,
      completedDealsCount: 22,
      sellerProfile: {
        displayName: 'Original Verified Seller',
        kycStatus: 'verified',
        isSellerVerified: true
      }
    });

    await IdentityVerification.create({
      userId: oldSeller._id,
      verificationType: 'ADULT_SELF',
      status: 'verified',
      canonicalNidHash: hmacSha256(config.NID_HMAC_SECRET, canonical),
      compositeDobHash: hmacSha256(config.NID_HMAC_SECRET, '1995-04-12:original'),
      storageKeys: { frontKey: 'f', backKey: 'b', selfieKey: 's' },
      livenessScore: 95
    });

    // Log in with NEW SIM phone
    await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', 'new-phone-dev')
      .send({ phoneNumber: newPhone, intent: 'PHONE_MIGRATION' });
    const newOtp = getMockSmsAdapter().getLastOtp(newPhone);

    const loginNew = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set('X-Device-Id', 'new-phone-dev')
      .send({ phoneNumber: newPhone, otpCode: newOtp });
    const newCookies = loginNew.headers['set-cookie'] as unknown as string[];
    const newAccess = extractCookieValue(newCookies, ACCESS_COOKIE_NAME);
    const tempRefresh = extractCookieValue(newCookies, REFRESH_COOKIE_NAME);
    const tempUserId = loginNew.body.data.user._id as string;

    // Upload recovery selfie to private R2
    const selfieKey = buildRecoverySelfieKey(tempUserId);
    await storage.putObject(config.R2_PRIVATE_BUCKET, selfieKey, Buffer.from('selfie'), 'image/jpeg');

    // Mismatched NID fails with 403
    const mismatchRes = await request(app)
      .post('/api/v1/auth/phone-migration')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${newAccess}`)
      .send({
        oldPhoneNumber: oldPhone,
        nidNumber: '1995269999991',
        dob: '1995-04-12',
        selfieKey
      });
    expect(mismatchRes.status).toBe(403);

    // Matching NID + selfie migrates account
    const okRes = await request(app)
      .post('/api/v1/auth/phone-migration')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${newAccess}`)
      .send({
        oldPhoneNumber: oldPhone,
        nidNumber: nid,
        dob: '1995-04-12',
        selfieKey
      });

    expect(okRes.status).toBe(200);
    expect(okRes.body.data.migratedUserId).toBe(oldSeller._id.toString());
    expect(okRes.body.data.newPhoneNumber).toBe(newPhone);
    expect(okRes.body.data.oldSessionsRevoked).toBe(true);

    // Old temp refresh token is now revoked
    const staleRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${tempRefresh}`);
    expect(staleRefresh.status).toBe(401);

    const updatedOldSeller = await User.findById(oldSeller._id).lean();
    expect(updatedOldSeller?.phoneNumber).toBe(newPhone);
    expect(updatedOldSeller?.trustScore).toBe(4.9);

    const tempUser = await User.findById(tempUserId).lean();
    expect(tempUser?.status).toBe('deleted');
  });

  it('fails over to secondary SMS gateway and returns 503 if both gateways fail', async () => {
    const failingPrimary: SmsProvider = {
      async send() {
        throw new Error('Primary down');
      }
    };
    const workingSecondary = getMockSmsAdapter();
    setSmsService(new FailoverSmsService(failingPrimary, workingSecondary));

    const res1 = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', 'dev-sms-1')
      .send({ phoneNumber: '+8801755000001' });
    expect(res1.status).toBe(200);
    expect(workingSecondary.getLastOtp('+8801755000001')).toMatch(/^\d{6}$/);

    // Both failing -> 503 EXTERNAL_PROVIDER_DEGRADED
    setSmsService(new FailoverSmsService(failingPrimary, failingPrimary));
    const res2 = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'test-pass')
      .set('X-Device-Id', 'dev-sms-2')
      .send({ phoneNumber: '+8801755000002' });
    expect(res2.status).toBe(503);
    expect(res2.body.error.code).toBe('EXTERNAL_PROVIDER_DEGRADED');
    expect(res2.body.error.retryAfterSeconds).toBe(60);
  });
});
