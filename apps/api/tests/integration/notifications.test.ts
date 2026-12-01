import { NOTIFICATION_TYPES } from '@becha-kena/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getMockPushAdapter } from '../../src/adapters/push/index.js';
import { getMockSmsAdapter } from '../../src/adapters/sms/index.js';
import { createApp } from '../../src/app.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import { Notification, User } from '../../src/models/index.js';
import { notificationService } from '../../src/services/notification.service.js';
import {
  InMemoryRealtimeEmitter,
  setRealtimeEmitter
} from '../../src/services/realtimeEmitter.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B19: Notification System, Preferences, FCM Cleanup & PRD §6 Matrix Coverage', () => {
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
    getMockPushAdapter().clear();
    getMockSmsAdapter().clear();
  });

  afterAll(async () => {
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  it('respects disabled optional preferences while enforcing mandatory SECURITY_ALERT/KYC push+SMS, and clears invalid FCM tokens', async () => {
    const user = await User.create({
      phoneNumber: '+8801711223344',
      fcmToken: 'invalid_token_should_be_cleared',
      notificationPrefs: {
        newMessage: false,
        offerUpdates: false,
        listingExpiry: false,
        dealConfirmation: false
      },
      sellerProfile: { displayName: 'Pref Tester', kycStatus: 'verified', isSellerVerified: true }
    });

    // 1. Optional preference disabled -> in-app saved + socket emitted, NO push enqueued
    const msgRes = await notificationService.notify(user._id, 'NEW_MESSAGE', {
      title: 'New Chat Message',
      body: 'Is this still available?'
    });
    expect(msgRes.pushEnqueued).toBe(false);
    expect(msgRes.smsDispatched).toBe(false);
    expect(await Notification.countDocuments({ userId: user._id, type: 'NEW_MESSAGE' })).toBe(1);
    expect(
      realtimeEmitter.events.some(
        (e) => e.event === 'notification' && e.target === user._id.toString()
      )
    ).toBe(true);

    // 2. Security alert -> ALWAYS pushed + SMS dispatched despite all optional prefs = false
    const secRes = await notificationService.notify(user._id, 'SECURITY_ALERT', {
      title: 'New Device Login',
      body: 'Unrecognized device accessed your account.'
    });
    expect(secRes.pushEnqueued).toBe(true);
    expect(secRes.smsDispatched).toBe(true);
    expect(getMockSmsAdapter().sent.length).toBe(1);
    expect(
      queueProducer.jobs.some((j) => j.queueName === QUEUE_NAMES.NOTIFICATION_PUSH)
    ).toBe(true);

    // 3. Delivering push to an invalid FCM token automatically unsets user.fcmToken
    const delivery = await notificationService.deliverQueuedPush({
      userId: user._id.toString(),
      title: 'New Device Login',
      body: 'Unrecognized device accessed your account.',
      type: 'SECURITY_ALERT'
    });
    expect(delivery.delivered).toBe(false);
    expect(delivery.clearedInvalidToken).toBe(true);

    const refreshedUser = await User.findById(user._id).lean();
    expect(refreshedUser?.fcmToken ?? null).toBeNull();
  });

  it('covers all PRD §6 notification types and serves paginated /notifications endpoints with unreadCount, mark-read, and read-all', async () => {
    const user = await User.create({
      phoneNumber: '+8801811223344',
      fcmToken: 'valid_fcm_device_token_123',
      sellerProfile: { displayName: 'Matrix User', kycStatus: 'verified', isSellerVerified: true }
    });
    const token = signAccessToken({
      userId: user._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });

    // Trigger every notification type in NOTIFICATION_TYPES (PRD §6 matrix coverage)
    for (const notifType of NOTIFICATION_TYPES) {
      await notificationService.notify(user._id, notifType, {
        title: `Title for ${notifType}`,
        body: `Body message for ${notifType}`
      });
    }

    expect(await Notification.countDocuments({ userId: user._id })).toBe(
      NOTIFICATION_TYPES.length
    );

    // Only KYC_APPROVED and SECURITY_ALERT should have triggered SMS
    expect(getMockSmsAdapter().sent).toHaveLength(2);

    // Paginate GET /api/v1/notifications
    const p1 = await request(app)
      .get('/api/v1/notifications?limit=5')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(p1.status).toBe(200);
    expect(p1.body.data).toHaveLength(5);
    expect(p1.body.meta.hasMore).toBe(true);
    expect(p1.body.meta.unreadCount).toBe(NOTIFICATION_TYPES.length);

    const firstId = p1.body.data[0]._id as string;
    const markOne = await request(app)
      .patch(`/api/v1/notifications/${firstId}/read`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(markOne.status).toBe(200);
    expect(markOne.body.data.unreadCount).toBe(NOTIFICATION_TYPES.length - 1);

    const markAll = await request(app)
      .post('/api/v1/notifications/read-all')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(markAll.status).toBe(200);
    expect(markAll.body.data.unreadCount).toBe(0);

    const unreadOnlyRes = await request(app)
      .get('/api/v1/notifications?unreadOnly=true')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(unreadOnlyRes.status).toBe(200);
    expect(unreadOnlyRes.body.data).toHaveLength(0);
  });
});
