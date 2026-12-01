import crypto from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getMockKycProvider, setKycProvider } from '../../src/adapters/porichoy/index.js';
import { InMemoryStorageAdapter, setStorage } from '../../src/adapters/storage/index.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import { IdentityVerification, User } from '../../src/models/index.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { hmacSha256 } from '../../src/utils/crypto.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B08: e-KYC Pipeline (Porichoy, Hashing, Guardian, Upgrade)', () => {
  const storage = new InMemoryStorageAdapter();
  const queueProducer = new InMemoryQueueProducer();
  const app = createApp();

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setStorage(storage);
    setQueueProducer(queueProducer);
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    storage.clear();
    queueProducer.clear();
    getMockKycProvider().reset();
    setKycProvider(null);
  });

  afterAll(async () => {
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  async function prepareUploadedKeys(token: string) {
    const urlsRes = await request(app)
      .post('/api/v1/kyc/upload-urls')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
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

  it('auto-approves adult KYC, stores only HMAC hashes (never raw NID), and blocks canonical duplicate (13-digit vs 10-digit)', async () => {
    const u1 = await User.create({ phoneNumber: '+8801711000011' });
    const u2 = await User.create({ phoneNumber: '+8801711000012' });

    const token1 = signAccessToken({ userId: u1._id.toString(), role: 'USER', isSellerVerified: false });
    const token2 = signAccessToken({ userId: u2._id.toString(), role: 'USER', isSellerVerified: false });

    // Map a 13-digit legacy NID and a 10-digit Smart NID to the exact same canonical Smart NID
    const legacy13Nid = '1995269123456';
    const smart10Nid = '5556667771';
    getMockKycProvider().nidCanonicalMap.set(legacy13Nid, smart10Nid);
    getMockKycProvider().nidCanonicalMap.set(smart10Nid, smart10Nid);

    const keys1 = await prepareUploadedKeys(token1);
    const submit1 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token1}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: legacy13Nid,
        fullName: 'Tanvir Rahman',
        dob: '1995-04-12',
        storageKeys: keys1
      });

    expect(submit1.status).toBe(200);
    expect(submit1.body.data.status).toBe('verified');
    expect(submit1.body.data.isSellerVerified).toBe(true);
    expect(
      queueProducer.jobs.some((j) => j.queueName === QUEUE_NAMES.KYC_NOTIFICATION)
    ).toBe(true);

    // Grep raw DB doc to ensure raw NID numbers NEVER appear anywhere in MongoDB
    const rawDoc = await IdentityVerification.findOne({ userId: u1._id })
      .select('+canonicalNidHash +compositeDobHash +porichoyResponse +porichoyRefId')
      .lean();
    const serialized = JSON.stringify(rawDoc);
    expect(serialized).not.toContain(legacy13Nid);
    expect(serialized).not.toContain(smart10Nid);

    // Verify GET /kyc/status
    const statusRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token1}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.status).toBe('verified');

    // Second user submits 10-digit Smart NID for same identity -> 409 NID_ALREADY_REGISTERED
    const keys2 = await prepareUploadedKeys(token2);
    const submit2 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token2}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: smart10Nid,
        fullName: 'Tanvir Rahman',
        dob: '1995-04-12',
        storageKeys: keys2
      });
    expect(submit2.status).toBe(409);
    expect(submit2.body.error.code).toBe('NID_ALREADY_REGISTERED');
  });

  it('routes borderline 65% face match to manual_review and rejects <50% face match', async () => {
    const u1 = await User.create({ phoneNumber: '+8801722000021' });
    const u2 = await User.create({ phoneNumber: '+8801722000022' });
    const token1 = signAccessToken({ userId: u1._id.toString(), role: 'USER', isSellerVerified: false });
    const token2 = signAccessToken({ userId: u2._id.toString(), role: 'USER', isSellerVerified: false });

    const mockProvider = getMockKycProvider();
    mockProvider.faceScores.set('mock-nid-8888888881', 65);
    mockProvider.faceScores.set('mock-nid-8888888882', 40);

    const keys1 = await prepareUploadedKeys(token1);
    const res1 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token1}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: '8888888881',
        fullName: 'Borderline User',
        dob: '1994-01-01',
        storageKeys: keys1
      });
    expect(res1.status).toBe(200);
    expect(res1.body.data.status).toBe('manual_review');
    expect(res1.body.data.isSellerVerified).toBe(false);

    const keys2 = await prepareUploadedKeys(token2);
    const res2 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token2}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: '8888888882',
        fullName: 'Rejected User',
        dob: '1994-01-01',
        storageKeys: keys2
      });
    expect(res2.status).toBe(200);
    expect(res2.body.data.status).toBe('rejected');
    expect(res2.body.data.rejectionReason).toBe('FACE_LIVENESS_FAIL');
  });

  it('gracefully falls back to 202 manual_review when Porichoy API times out (NID ending 777)', async () => {
    const u = await User.create({ phoneNumber: '+8801733000031' });
    const token = signAccessToken({ userId: u._id.toString(), role: 'USER', isSellerVerified: false });

    const keys = await prepareUploadedKeys(token);
    const res = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: '1234567777',
        fullName: 'Timeout User',
        dob: '1994-01-01',
        storageKeys: keys
      });

    expect(res.status).toBe(202);
    expect(res.body.data.status).toBe('manual_review');

    const saved = await IdentityVerification.findOne({ userId: u._id }).select('+storageKeys').lean();
    expect(saved?.status).toBe('manual_review');
    expect(saved?.storageKeys.frontKey).toBe(keys.frontKey);
  });

  it('enforces max 2 minors per guardian, ADULT_SIBLING >= 21, and upgrade-adult frees guardian slot', async () => {
    const m1 = await User.create({ phoneNumber: '+8801744000041' });
    const m2 = await User.create({ phoneNumber: '+8801744000042' });
    const m3 = await User.create({ phoneNumber: '+8801744000043' });

    const t1 = signAccessToken({ userId: m1._id.toString(), role: 'USER', isSellerVerified: false });
    const t2 = signAccessToken({ userId: m2._id.toString(), role: 'USER', isSellerVerified: false });
    const t3 = signAccessToken({ userId: m3._id.toString(), role: 'USER', isSellerVerified: false });

    const guardianNid = '3334445551';

    // Reject ADULT_SIBLING aged 20 (< 21 rule)
    const keysUnderage = await prepareUploadedKeys(t1);
    const twentyYearsAgo = new Date();
    twentyYearsAgo.setUTCFullYear(twentyYearsAgo.getUTCFullYear() - 20);
    const dob20 = twentyYearsAgo.toISOString().slice(0, 10);

    const badSibling = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t1}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Elder Brother',
        dob: dob20,
        guardianName: 'Elder Brother',
        guardianRelationship: 'ADULT_SIBLING',
        storageKeys: keysUnderage
      });
    expect(badSibling.status).toBe(400);

    // Approve 1st minor under guardian
    const ok1 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t1}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Guardian Father',
        dob: '1975-02-10',
        sellerDob: '2010-05-01',
        guardianName: 'Guardian Father',
        guardianRelationship: 'FATHER',
        storageKeys: keysUnderage
      });
    expect(ok1.status).toBe(200);
    expect(ok1.body.data.status).toBe('verified');

    // Approve 2nd minor under same guardian
    const keys2 = await prepareUploadedKeys(t2);
    const ok2 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t2}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Guardian Father',
        dob: '1975-02-10',
        sellerDob: '2011-05-01',
        guardianName: 'Guardian Father',
        guardianRelationship: 'FATHER',
        storageKeys: keys2
      });
    expect(ok2.status).toBe(200);

    // 3rd minor under same guardian -> 422 GUARDIAN_MINOR_LIMIT_REACHED
    const keys3 = await prepareUploadedKeys(t3);
    const fail3 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t3}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Guardian Father',
        dob: '1975-02-10',
        sellerDob: '2012-05-01',
        guardianName: 'Guardian Father',
        guardianRelationship: 'FATHER',
        storageKeys: keys3
      });
    expect(fail3.status).toBe(422);
    expect(fail3.body.error.code).toBe('GUARDIAN_MINOR_LIMIT_REACHED');

    // Minor #1 turns 18 and upgrades to adult self-NID -> detaches from guardian slot!
    const upgradeKeys = await prepareUploadedKeys(t1);
    const t1Verified = signAccessToken({
      userId: m1._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const upgRes = await request(app)
      .post('/api/v1/kyc/upgrade-adult')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t1Verified}`)
      .send({
        nidNumber: '2007123451',
        fullName: 'Minor Turned Adult',
        dob: '2005-01-01',
        storageKeys: upgradeKeys
      });
    expect(upgRes.status).toBe(200);
    expect(upgRes.body.data.detachedFromGuardian).toBe(true);

    // Now Minor #3 CAN register under the guardian because Minor #1 freed the slot!
    const ok3 = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t3}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'MINOR_GUARDIAN',
        nidNumber: guardianNid,
        fullName: 'Guardian Father',
        dob: '1975-02-10',
        sellerDob: '2012-05-01',
        guardianName: 'Guardian Father',
        guardianRelationship: 'FATHER',
        storageKeys: keys3
      });
    expect(ok3.status).toBe(200);
    expect(ok3.body.data.status).toBe('verified');
  });

  it('rejects blacklisted NID hashes (403) and storage keys belonging to another user (400)', async () => {
    const u1 = await User.create({ phoneNumber: '+8801755000051' });
    const u2 = await User.create({ phoneNumber: '+8801755000052' });
    const t1 = signAccessToken({ userId: u1._id.toString(), role: 'USER', isSellerVerified: false });
    const t2 = signAccessToken({ userId: u2._id.toString(), role: 'USER', isSellerVerified: false });

    const redis = setupTestRedis();
    const bannedNid = '9998887771';
    getMockKycProvider().nidCanonicalMap.set(bannedNid, bannedNid);
    await redis.sadd('blacklisted_nid_hashes', hmacSha256(config.NID_HMAC_SECRET, bannedNid));

    const keys1 = await prepareUploadedKeys(t1);
    const bannedRes = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t1}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: bannedNid,
        fullName: 'Banned Person',
        dob: '1990-01-01',
        storageKeys: keys1
      });
    expect(bannedRes.status).toBe(403);
    expect(bannedRes.body.error.code).toBe('ACCOUNT_SUSPENDED_OR_BANNED');

    // User 2 tries to submit User 1's storage keys -> 400
    const stolenKeyRes = await request(app)
      .post('/api/v1/kyc/submit')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${t2}`)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        verificationType: 'ADULT_SELF',
        nidNumber: '1112223331',
        fullName: 'Thief',
        dob: '1990-01-01',
        storageKeys: keys1
      });
    expect(stolenKeyRes.status).toBe(400);
  });
});
