import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getStorage } from '../../src/adapters/storage/index.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { getRedis } from '../../src/config/redis.js';
import { InMemoryQueueProducer, setQueueProducer } from '../../src/jobs/queues.js';
import {
  AdminAuditLog,
  AdminTwoFactorSecret,
  BanAppeal,
  Category,
  IdentityVerification,
  Listing,
  Report,
  User
} from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { generateTotpCode } from '../../src/services/admin2fa.service.js';
import {
  InMemoryRealtimeEmitter,
  setRealtimeEmitter
} from '../../src/services/realtimeEmitter.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { decryptAesGcm, encryptAesGcm, hmacSha256 } from '../../src/utils/crypto.js';
import { buildWarrantKey } from '../../src/utils/storageKeys.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B18: Admin RBAC Least-Privilege Matrix, TOTP 2FA, Kill Switch & Warrant Export', () => {
  const queueProducer = new InMemoryQueueProducer();
  const realtimeEmitter = new InMemoryRealtimeEmitter();
  const app = createApp();

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setQueueProducer(queueProducer);
    setRealtimeEmitter(realtimeEmitter);
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    queueProducer.clear();
    realtimeEmitter.clear();
    await runSeed();
  });

  afterAll(async () => {
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  async function createStaffWith2fa(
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
    expect(enrollRes.body.data.otpauthUri).toContain('otpauth://totp/');
    expect(enrollRes.body.data.qrDataUrl).toContain('data:image/png;base64,');

    const secretDoc = await AdminTwoFactorSecret.findOne({ userId: staff._id })
      .select('+secretEncrypted')
      .lean();
    if (!secretDoc) throw new Error('Expected 2FA secret document');
    const rawSecret = decryptAesGcm(secretDoc.secretEncrypted, config.TOTP_ENC_KEY);
    const code = generateTotpCode(rawSecret);

    const confirmRes = await request(app)
      .post('/api/v1/admin/2fa/confirm')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .set('X-Device-Id', deviceId)
      .send({ code });
    expect(confirmRes.status).toBe(200);

    // Clear replay lock so subsequent tests can generate fresh codes within the same 30s window
    await getRedis().del(`totp_used:${staff._id.toString()}:${code}`);

    return { staff, token, rawSecret, deviceId };
  }

  it('enforces the PRD §2.1-B table-driven RBAC least-privilege matrix across USER, MODERATOR, COMPLIANCE_OFFICER, and ADMIN_LEAD', async () => {
    const normalUser = await User.create({
      phoneNumber: '+8801811000001',
      role: 'USER',
      sellerProfile: { displayName: 'Regular User', kycStatus: 'pending', isSellerVerified: false }
    });
    const userToken = signAccessToken({
      userId: normalUser._id.toString(),
      role: 'USER',
      isSellerVerified: false,
      deviceId: 'dev-user'
    });

    const mod = await createStaffWith2fa('+8801811000002', 'MODERATOR', 'dev-mod');
    const comp = await createStaffWith2fa('+8801811000003', 'COMPLIANCE_OFFICER', 'dev-comp');
    const lead = await createStaffWith2fa('+8801811000004', 'ADMIN_LEAD', 'dev-lead');

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const listing = await Listing.create({
      sellerId: normalUser._id,
      categoryId: mobiles?._id,
      title: 'Escalated Test Listing',
      description: 'Listing used to validate RBAC matrix across moderator and compliance roles.',
      condition: 'used_good',
      price: 15000,
      contactPhone: '+8801811000001',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: [
        {
          cdnUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
          r2Key: 'listings/seed/a.webp',
          sortOrder: 0,
          ocrFlagged: false
        },
        {
          cdnUrl: `${config.CDN_BASE_URL}/listings/seed/b.webp`,
          r2Key: 'listings/seed/b.webp',
          sortOrder: 1,
          ocrFlagged: false
        }
      ],
      coverImageUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
      sellerSnapshot: { displayName: 'Regular User', isSellerVerified: true, trustScore: 4.0 },
      status: 'under_review',
      moderationEscalatedAt: new Date(),
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    const report = await Report.create({
      reporterId: lead.staff._id,
      targetType: 'LISTING',
      targetId: listing._id,
      reason: 'FAKE_PRODUCT',
      description: 'Flagged listing for RBAC action test.'
    });

    const matrixCases: Array<{
      label: string;
      method: 'get' | 'post' | 'patch';
      path: string;
      body?: Record<string, unknown>;
      expected: {
        USER: number;
        MODERATOR: number;
        COMPLIANCE_OFFICER: number;
        ADMIN_LEAD: number;
      };
    }> = [
      {
        label: 'GET /admin/reports',
        method: 'get',
        path: '/api/v1/admin/reports',
        expected: { USER: 403, MODERATOR: 200, COMPLIANCE_OFFICER: 200, ADMIN_LEAD: 200 }
      },
      {
        label: 'GET /admin/kyc-queue',
        method: 'get',
        path: '/api/v1/admin/kyc-queue',
        expected: { USER: 403, MODERATOR: 403, COMPLIANCE_OFFICER: 200, ADMIN_LEAD: 200 }
      },
      {
        label: 'GET /admin/appeals',
        method: 'get',
        path: '/api/v1/admin/appeals',
        expected: { USER: 403, MODERATOR: 403, COMPLIANCE_OFFICER: 200, ADMIN_LEAD: 200 }
      },
      {
        label: 'GET /admin/queue-health',
        method: 'get',
        path: '/api/v1/admin/queue-health',
        expected: { USER: 403, MODERATOR: 403, COMPLIANCE_OFFICER: 403, ADMIN_LEAD: 200 }
      },
      {
        label: 'PATCH /admin/categories/:id',
        method: 'patch',
        path: `/api/v1/admin/categories/${mobiles?._id.toString()}`,
        body: { minPriceBDT: 600 },
        expected: { USER: 403, MODERATOR: 403, COMPLIANCE_OFFICER: 403, ADMIN_LEAD: 200 }
      },
      {
        label: 'POST /admin/listings/:id/moderation-decision (Compliance forbidden per §2.1-B)',
        method: 'post',
        path: `/api/v1/admin/listings/${listing._id.toString()}/moderation-decision`,
        body: { decision: 'APPROVE', note: 'Cleared after visual inspection.' },
        expected: { USER: 403, MODERATOR: 200, COMPLIANCE_OFFICER: 403, ADMIN_LEAD: 409 } // 409 on Lead only because Moderator already moved it to active!
      }
    ];

    const actors = {
      USER: { token: userToken, deviceId: 'dev-user' },
      MODERATOR: { token: mod.token, deviceId: mod.deviceId },
      COMPLIANCE_OFFICER: { token: comp.token, deviceId: comp.deviceId },
      ADMIN_LEAD: { token: lead.token, deviceId: lead.deviceId }
    } as const;

    for (const tc of matrixCases) {
      for (const roleKey of ['USER', 'COMPLIANCE_OFFICER', 'MODERATOR', 'ADMIN_LEAD'] as const) {
        const actor = actors[roleKey];
        const agent = request(app);
        const req = agent[tc.method](tc.path)
          .set('Cookie', `${ACCESS_COOKIE_NAME}=${actor.token}`)
          .set('X-Device-Id', actor.deviceId);
        const res = tc.body ? await req.send(tc.body) : await req;
        expect(res.status, `${tc.label} as ${roleKey}`).toBe(tc.expected[roleKey]);
      }
    }

    // Verify action-level least-privilege on PATCH /admin/reports/:id:
    // Compliance cannot REMOVE_LISTING (403); Moderator cannot SUSPEND_USER (403)
    const compRemove = await request(app)
      .patch(`/api/v1/admin/reports/${report._id.toString()}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${comp.token}`)
      .set('X-Device-Id', comp.deviceId)
      .send({
        status: 'resolved',
        actionTaken: 'REMOVE_LISTING',
        resolutionNote: 'Compliance trying to remove listing.'
      });
    expect(compRemove.status).toBe(403);

    const modSuspend = await request(app)
      .patch(`/api/v1/admin/reports/${report._id.toString()}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${mod.token}`)
      .set('X-Device-Id', mod.deviceId)
      .send({
        status: 'resolved',
        actionTaken: 'SUSPEND_USER',
        resolutionNote: 'Moderator trying to suspend user.'
      });
    expect(modSuspend.status).toBe(403);
  });

  it('rejects replayed TOTP codes, enforces guardian contamination on permanent ban, reinstates on appeal approval, and exports encrypted warrant ZIP', async () => {
    const lead = await createStaffWith2fa('+8801811000010', 'ADMIN_LEAD', 'dev-lead-main');
    const comp = await createStaffWith2fa('+8801811000011', 'COMPLIANCE_OFFICER', 'dev-comp-main');

    const guardianHash = hmacSha256(config.NID_HMAC_SECRET, '1234567890');
    const minor1DobHash = hmacSha256(config.NID_HMAC_SECRET, '2010-05-01:minor one');
    const minor2DobHash = hmacSha256(config.NID_HMAC_SECRET, '2011-06-01:minor two');

    const minor1 = await User.create({
      phoneNumber: '+8801911000001',
      activeListingCount: 1,
      deviceIds: ['fraud-device-01'],
      sellerProfile: { displayName: 'Minor Seller 1', kycStatus: 'verified', isSellerVerified: true }
    });
    const minor2 = await User.create({
      phoneNumber: '+8801911000002',
      activeListingCount: 0,
      sellerProfile: { displayName: 'Minor Seller 2', kycStatus: 'verified', isSellerVerified: true }
    });

    await getStorage().putObject(
      config.R2_PRIVATE_BUCKET,
      `kyc/${minor1._id.toString()}/front.enc`,
      Buffer.from('encrypted-front'),
      'application/octet-stream'
    );
    await getStorage().putObject(
      config.R2_PRIVATE_BUCKET,
      `kyc/${minor1._id.toString()}/back.enc`,
      Buffer.from('encrypted-back'),
      'application/octet-stream'
    );
    await getStorage().putObject(
      config.R2_PRIVATE_BUCKET,
      `kyc/${minor1._id.toString()}/selfie.enc`,
      Buffer.from('encrypted-selfie'),
      'application/octet-stream'
    );

    await IdentityVerification.create([
      {
        userId: minor1._id,
        verificationType: 'MINOR_GUARDIAN',
        status: 'verified',
        canonicalNidHash: guardianHash,
        compositeDobHash: minor1DobHash,
        guardianCanonicalNidHash: guardianHash,
        guardianName: 'Guardian Parent',
        guardianRelationship: 'FATHER',
        storageKeys: {
          frontKey: `kyc/${minor1._id.toString()}/front.enc`,
          backKey: `kyc/${minor1._id.toString()}/back.enc`,
          selfieKey: `kyc/${minor1._id.toString()}/selfie.enc`
        },
        porichoyResponse: encryptAesGcm(
          JSON.stringify({ verifiedName: 'Guardian Parent' }),
          config.KYC_RESPONSE_ENC_KEY
        ),
        livenessScore: 92,
        verifiedAt: new Date()
      },
      {
        userId: minor2._id,
        verificationType: 'MINOR_GUARDIAN',
        status: 'verified',
        canonicalNidHash: guardianHash,
        compositeDobHash: minor2DobHash,
        guardianCanonicalNidHash: guardianHash,
        guardianName: 'Guardian Parent',
        guardianRelationship: 'FATHER',
        storageKeys: {
          frontKey: `kyc/${minor2._id.toString()}/front.enc`,
          backKey: `kyc/${minor2._id.toString()}/back.enc`,
          selfieKey: `kyc/${minor2._id.toString()}/selfie.enc`
        },
        livenessScore: 90,
        verifiedAt: new Date()
      }
    ]);

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    await Listing.create({
      sellerId: minor1._id,
      categoryId: mobiles?._id,
      title: 'Minor 1 Active Phone Listing',
      description: 'Active listing owned by Minor 1 that must be deleted upon permanent ban.',
      condition: 'used_good',
      price: 18000,
      contactPhone: '+8801911000001',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: [
        {
          cdnUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
          r2Key: 'listings/seed/a.webp',
          sortOrder: 0,
          ocrFlagged: false
        },
        {
          cdnUrl: `${config.CDN_BASE_URL}/listings/seed/b.webp`,
          r2Key: 'listings/seed/b.webp',
          sortOrder: 1,
          ocrFlagged: false
        }
      ],
      coverImageUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
      sellerSnapshot: { displayName: 'Minor Seller 1', isSellerVerified: true, trustScore: 4.2 },
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    // 1. Execute Global Kill Switch on Minor 1 with fresh TOTP
    const totp1 = generateTotpCode(lead.rawSecret);
    const banRes = await request(app)
      .post(`/api/v1/admin/users/${minor1._id.toString()}/ban`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${lead.token}`)
      .set('X-Device-Id', lead.deviceId)
      .set('X-Admin-TOTP', totp1)
      .send({
        banReason: 'CONFIRMED_ADVANCE_FEE_FRAUD',
        blacklistCanonicalNid: true,
        blacklistDeviceIds: true,
        internalEvidenceNote: 'Confirmed fraud across multiple buyer reports.'
      });
    expect(banRes.status).toBe(200);
    expect(banRes.body.data.listingsRemovedCount).toBe(1);
    expect(banRes.body.data.linkedMinorAccountsSuspended).toBe(1);

    // Verify Minor 2 suspended (Contamination Rule), sockets revoked, NID & device blacklisted
    const updatedMinor2 = await User.findById(minor2._id).lean();
    expect(updatedMinor2?.status).toBe('suspended');
    expect(await getRedis().sismember('banned_users', minor1._id.toString())).toBe(1);
    expect(await getRedis().sismember('banned_users', minor2._id.toString())).toBe(1);
    expect(await getRedis().sismember('blacklisted_nid_hashes', guardianHash)).toBe(1);
    expect(await getRedis().sismember('blacklisted_devices', 'fraud-device-01')).toBe(1);
    expect(
      realtimeEmitter.events.some(
        (e) => e.event === 'connection_revoked' && e.target === minor1._id.toString()
      )
    ).toBe(true);

    // 2. Replaying the exact same TOTP code on warrant-export MUST fail with 403 ADMIN_2FA_INVALID
    const replayRes = await request(app)
      .post('/api/v1/admin/warrant-export')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${lead.token}`)
      .set('X-Device-Id', lead.deviceId)
      .set('X-Admin-TOTP', totp1)
      .send({
        targetUserId: minor1._id.toString(),
        warrantReferenceNumber: 'DMP-CYBER-2026-8841',
        issuingAuthority: 'DMP Cyber Crime Unit'
      });
    expect(replayRes.status).toBe(403);
    expect(replayRes.body.error.code).toBe('ADMIN_2FA_INVALID');

    // Clear replay lock in test Redis to simulate next 30s TOTP window and export warrant bundle
    await getRedis().del(`totp_used:${lead.staff._id.toString()}:${totp1}`);
    const freshTotp = generateTotpCode(lead.rawSecret);
    const warrantRes = await request(app)
      .post('/api/v1/admin/warrant-export')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${lead.token}`)
      .set('X-Device-Id', lead.deviceId)
      .set('X-Admin-TOTP', freshTotp)
      .send({
        targetUserId: minor1._id.toString(),
        warrantReferenceNumber: 'DMP-CYBER-2026-8841',
        issuingAuthority: 'DMP Cyber Crime Unit',
        includeKycImages: true
      });
    expect(warrantRes.status).toBe(200);
    expect(warrantRes.body.data.exportDownloadUrl).toBeTruthy();
    expect(warrantRes.body.data.archivePassword).toHaveLength(32);

    const zipBytes = await getStorage().getObject(
      config.R2_PRIVATE_BUCKET,
      buildWarrantKey('DMP-CYBER-2026-8841')
    );
    expect(zipBytes.subarray(0, 2).toString('ascii')).toBe('PK');

    // 3. Appeal reinstatement clears ban & blacklists
    const appeal = await BanAppeal.create({
      userId: minor1._id,
      appealReason: 'Device was stolen; police GD verified.',
      contactEmailOrPhone: minor1.phoneNumber,
      evidenceKeys: [],
      status: 'pending'
    });

    const appealApprove = await request(app)
      .post(`/api/v1/admin/appeals/${appeal._id.toString()}/decision`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${comp.token}`)
      .set('X-Device-Id', comp.deviceId)
      .send({
        decision: 'APPROVE',
        reviewNote: 'Verified official GD copy; reinstating account.'
      });
    expect(appealApprove.status).toBe(200);
    expect(appealApprove.body.data.userReinstated).toBe(true);
    expect(await getRedis().sismember('banned_users', minor1._id.toString())).toBe(0);
    expect(await getRedis().sismember('blacklisted_nid_hashes', guardianHash)).toBe(0);
    expect(await getRedis().sismember('blacklisted_devices', 'fraud-device-01')).toBe(0);

    // 4. Verify immutable audit logs written for every admin action
    const auditActions = (await AdminAuditLog.find({}).lean()).map((a) => a.action);
    expect(auditActions).toEqual(
      expect.arrayContaining(['USER_BAN', 'WARRANT_EXPORT', 'APPEAL_APPROVE'])
    );
  });
});
