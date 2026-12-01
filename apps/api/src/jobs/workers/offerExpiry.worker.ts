import { Types } from 'mongoose';

import { ChatMessage, ChatThread } from '../../models/index.js';
import { notificationService } from '../../services/notification.service.js';
import { getRealtimeEmitter } from '../../services/realtimeEmitter.js';

export interface OfferExpiryJobData {
  threadId: string;
  offerId: string;
}

/**
 * Delayed 72h offer expiry worker (FR-CHT-04):
 * Only transitions offers still in `'pending'` status; safely ignores accepted/rejected/superseded offers.
 */
export async function processOfferExpiryJob(
  data: OfferExpiryJobData
): Promise<{ outcome: 'expired' | 'ignored' }> {
  if (!Types.ObjectId.isValid(data.threadId) || !Types.ObjectId.isValid(data.offerId)) {
    return { outcome: 'ignored' };
  }

  const updated = await ChatThread.findOneAndUpdate(
    {
      _id: new Types.ObjectId(data.threadId),
      'currentOffer.offerId': new Types.ObjectId(data.offerId),
      'currentOffer.status': 'pending'
    },
    {
      $set: { 'currentOffer.status': 'expired' }
    },
    { new: true }
  );

  if (!updated || !updated.currentOffer) {
    return { outcome: 'ignored' };
  }

  const now = new Date();
  const sysBody = `Offer of ${updated.currentOffer.amount.toLocaleString('en-US')} BDT expired after 72 hours.`;

  const sysMsg = await ChatMessage.create({
    threadId: updated._id,
    clientMessageId: `system-offer-expired-${data.offerId}`,
    senderId: updated.currentOffer.proposedBy,
    type: 'SYSTEM',
    body: sysBody,
    moderationFlag: 'CLEAN'
  });

  await ChatThread.updateOne(
    { _id: updated._id },
    { $set: { lastMessage: { body: sysBody, senderId: sysMsg.senderId, createdAt: now } } }
  );

  const emitter = getRealtimeEmitter();
  await Promise.all([
    emitter.emitOfferUpdated(data.threadId, {
      threadId: data.threadId,
      currentOffer: {
        offerId: updated.currentOffer.offerId.toString(),
        amount: updated.currentOffer.amount,
        agreedPrice: updated.currentOffer.agreedPrice ?? null,
        proposedBy: updated.currentOffer.proposedBy.toString(),
        status: 'expired',
        expiresAt: new Date(updated.currentOffer.expiresAt).toISOString()
      },
      listingStatus: updated.listingSnapshot.status
    }),
    emitter.emitNewMessage(data.threadId, {
      _id: sysMsg._id.toString(),
      threadId: data.threadId,
      clientMessageId: sysMsg.clientMessageId,
      senderId: sysMsg.senderId.toString(),
      type: 'SYSTEM',
      body: sysBody,
      moderationFlag: 'CLEAN',
      createdAt: sysMsg.createdAt.toISOString()
    }),
    notificationService.notify(updated.buyerId, 'OFFER_EXPIRED', {
      title: 'Offer Expired',
      body: `Your offer on ${updated.listingSnapshot.title} expired.`,
      data: { threadId: data.threadId, offerId: data.offerId }
    }),
    notificationService.notify(
      updated.sellerId,
      'OFFER_EXPIRED',
      {
        title: 'Pending Offer Expired',
        body: `An unanswered offer on ${updated.listingSnapshot.title} expired after 72 hours.`,
        data: { threadId: data.threadId, offerId: data.offerId }
      },
      ['in_app']
    )
  ]);

  return { outcome: 'expired' };
}
