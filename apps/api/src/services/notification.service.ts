import {
  ERROR_CODES,
  objectIdSchema,
  type ListNotificationsQueryDto,
  type NotificationType
} from '@becha-kena/shared';
import { Types } from 'mongoose';
import { z } from 'zod';

import { getPushProvider } from '../adapters/push/index.js';
import { getSmsService } from '../adapters/sms/index.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import { Notification, User, type IUser } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

import { getRealtimeEmitter } from './realtimeEmitter.js';

export type DeliveryChannel = 'in_app' | 'push' | 'sms';

export interface NotifyPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

const notificationCursorSchema = z.object({
  createdAt: z.string().datetime(),
  id: objectIdSchema
});

/**
 * Default delivery channels per PRD.md §6 Event & Notification Matrix.
 */
export function defaultChannelsForType(type: NotificationType): DeliveryChannel[] {
  switch (type) {
    case 'KYC_APPROVED':
    case 'SECURITY_ALERT':
      return ['in_app', 'push', 'sms'];
    case 'LISTING_UNDER_REVIEW':
      return ['in_app'];
    case 'KYC_MANUAL_REVIEW':
    case 'KYC_REJECTED':
    case 'NEW_MESSAGE':
    case 'OFFER_RECEIVED':
    case 'OFFER_UPDATED':
    case 'OFFER_EXPIRED':
    case 'LISTING_REVIEW_ESCALATED':
    case 'LISTING_APPROVED':
    case 'LISTING_UNAVAILABLE':
    case 'LISTING_EXPIRING':
    case 'LISTING_EXPIRED':
    case 'CONFIRM_PURCHASE':
    case 'ACCOUNT_STATUS':
      return ['in_app', 'push'];
  }
}

/**
 * Checks whether a push notification is allowed under user preferences.
 * Security-critical & compliance events (KYC_*, SECURITY_ALERT, ACCOUNT_STATUS, LISTING_UNAVAILABLE)
 * are ALWAYS sent and cannot be disabled (PRD §4 VAL, prompt.md B19).
 */
export function isPushAllowedByPrefs(
  type: NotificationType,
  prefs?: IUser['notificationPrefs'] | null
): boolean {
  if (!prefs) return true;

  switch (type) {
    case 'NEW_MESSAGE':
      return prefs.newMessage !== false;
    case 'OFFER_RECEIVED':
    case 'OFFER_UPDATED':
    case 'OFFER_EXPIRED':
      return prefs.offerUpdates !== false;
    case 'LISTING_EXPIRING':
    case 'LISTING_EXPIRED':
      return prefs.listingExpiry !== false;
    case 'CONFIRM_PURCHASE':
      return prefs.dealConfirmation !== false;
    case 'KYC_APPROVED':
    case 'KYC_MANUAL_REVIEW':
    case 'KYC_REJECTED':
    case 'SECURITY_ALERT':
    case 'ACCOUNT_STATUS':
    case 'LISTING_UNAVAILABLE':
    case 'LISTING_UNDER_REVIEW':
    case 'LISTING_REVIEW_ESCALATED':
    case 'LISTING_APPROVED':
      return true;
  }
}

const SMS_ELIGIBLE_TYPES = new Set<NotificationType>(['KYC_APPROVED', 'SECURITY_ALERT']);

function stringifyPushData(data: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data) return out;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

export class NotificationService {
  async notify(
    userId: string | Types.ObjectId,
    type: NotificationType,
    payload: NotifyPayload,
    channels?: DeliveryChannel[]
  ) {
    const userIdStr = typeof userId === 'string' ? userId : userId.toString();
    const userObjId = typeof userId === 'string' ? new Types.ObjectId(userId) : userId;
    const activeChannels = new Set<DeliveryChannel>(channels ?? defaultChannelsForType(type));

    // (a) Always persist in-app notification document (Decision D-05)
    const createdDoc = await Notification.create({
      userId: userObjId,
      type,
      title: payload.title,
      body: payload.body,
      data: payload.data ?? {}
    });

    const serialized = {
      _id: createdDoc._id.toString(),
      userId: userIdStr,
      type: createdDoc.type,
      title: createdDoc.title,
      body: createdDoc.body,
      data: createdDoc.data ?? {},
      readAt: null,
      createdAt: createdDoc.createdAt.toISOString()
    };

    // (b) Emit real-time notification to personal user room
    await getRealtimeEmitter().emitNotification(userIdStr, serialized);

    const needsUserLookup = activeChannels.has('push') || activeChannels.has('sms');
    const user = needsUserLookup
      ? await User.findById(userObjId)
          .select('phoneNumber fcmToken notificationPrefs status')
          .lean()
      : null;

    let pushEnqueued = false;
    let smsDispatched = false;

    // (c) Enqueue push job if channel requested AND user preference allows it
    if (
      activeChannels.has('push') &&
      user &&
      user.status !== 'deleted' &&
      isPushAllowedByPrefs(type, user.notificationPrefs)
    ) {
      await getQueueProducer().enqueue(QUEUE_NAMES.NOTIFICATION_PUSH, 'deliver_push', {
        notificationId: serialized._id,
        userId: userIdStr,
        type,
        title: payload.title,
        body: payload.body,
        data: payload.data ?? {}
      });
      pushEnqueued = true;
    }

    // (d) SMS strictly limited to KYC_APPROVED & SECURITY_ALERT (plus OTP handled in OtpService)
    if (
      activeChannels.has('sms') &&
      SMS_ELIGIBLE_TYPES.has(type) &&
      user &&
      user.status !== 'deleted' &&
      user.phoneNumber
    ) {
      try {
        await getSmsService().send(user.phoneNumber, `Becha-Kena: ${payload.body}`);
        smsDispatched = true;
      } catch (err) {
        logger.warn({ err, type, userId: userIdStr }, 'Non-blocking notification SMS failed');
      }
    }

    return {
      notification: serialized,
      pushEnqueued,
      smsDispatched
    };
  }

  /**
   * Executes actual FCM push delivery from `notification_push_queue` worker,
   * automatically clearing invalid/expired FCM tokens on the User document.
   */
  async deliverQueuedPush(jobData: {
    userId: string;
    title?: string;
    body?: string;
    type?: string;
    data?: Record<string, unknown>;
  }): Promise<{ delivered: boolean; clearedInvalidToken: boolean }> {
    const user = await User.findById(jobData.userId).select('_id fcmToken status').lean();
    if (!user || user.status === 'deleted' || !user.fcmToken) {
      return { delivered: false, clearedInvalidToken: false };
    }

    const res = await getPushProvider().send(user.fcmToken, {
      title: jobData.title ?? 'Becha-Kena Update',
      body: jobData.body ?? 'You have a new update on Becha-Kena.',
      data: stringifyPushData({
        ...(jobData.data ?? {}),
        ...(jobData.type ? { type: jobData.type } : {})
      })
    });

    if (!res.ok && res.invalidToken) {
      await User.updateOne(
        { _id: user._id, fcmToken: user.fcmToken },
        { $unset: { fcmToken: 1 } }
      );
      return { delivered: false, clearedInvalidToken: true };
    }

    return { delivered: res.ok, clearedInvalidToken: false };
  }

  async listForUser(userId: string, query: ListNotificationsQueryDto) {
    const userObjId = new Types.ObjectId(userId);
    const filter: Record<string, unknown> = { userId: userObjId };
    if (query.unreadOnly) {
      filter['readAt'] = null;
    }

    if (query.cursor) {
      let decoded: { createdAt: Date; id: Types.ObjectId };
      try {
        const parsed = notificationCursorSchema.parse(
          JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
        );
        decoded = { createdAt: new Date(parsed.createdAt), id: new Types.ObjectId(parsed.id) };
      } catch {
        throw AppError.badRequest('Invalid pagination cursor.', ERROR_CODES.VALIDATION_ERROR);
      }
      filter['$or'] = [
        { createdAt: { $lt: decoded.createdAt } },
        { createdAt: decoded.createdAt, _id: { $lt: decoded.id } }
      ];
    }

    const [rows, unreadCount] = await Promise.all([
      Notification.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(query.limit + 1)
        .lean(),
      Notification.countDocuments({ userId: userObjId, readAt: null })
    ]);

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

    let nextCursor: string | null = null;
    const last = hasMore ? pageRows.at(-1) : undefined;
    if (last) {
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: new Date(last.createdAt).toISOString(),
          id: last._id.toString()
        }),
        'utf8'
      ).toString('base64url');
    }

    const data = pageRows.map((n) => ({
      _id: n._id.toString(),
      type: n.type,
      title: n.title,
      body: n.body,
      data: n.data ?? {},
      readAt: n.readAt ? new Date(n.readAt).toISOString() : null,
      createdAt: new Date(n.createdAt).toISOString()
    }));

    return {
      data,
      meta: {
        nextCursor,
        hasMore,
        unreadCount
      }
    };
  }

  async markRead(userId: string, notificationId: string) {
    const notif = await Notification.findById(notificationId);
    if (!notif) {
      throw AppError.notFound('Notification not found.');
    }
    if (notif.userId.toString() !== userId) {
      throw AppError.forbidden('You cannot modify another user’s notification.');
    }

    if (!notif.readAt) {
      notif.readAt = new Date();
      await notif.save();
    }

    const unreadCount = await Notification.countDocuments({
      userId: new Types.ObjectId(userId),
      readAt: null
    });

    return {
      _id: notif._id.toString(),
      readAt: notif.readAt.toISOString(),
      unreadCount
    };
  }

  async markAllRead(userId: string) {
    const now = new Date();
    const res = await Notification.updateMany(
      { userId: new Types.ObjectId(userId), readAt: null },
      { $set: { readAt: now } }
    );

    return {
      markedReadCount: res.modifiedCount,
      unreadCount: 0
    };
  }
}

export const notificationService = new NotificationService();
