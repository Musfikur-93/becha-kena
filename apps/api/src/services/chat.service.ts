import {
  ERROR_CODES,
  LIMITS,
  objectIdSchema,
  type ListChatMessagesQueryDto,
  type ListChatThreadsQueryDto,
  type RespondToOfferDto,
  type SendMessageDto
} from '@becha-kena/shared';
import { Types } from 'mongoose';
import { z } from 'zod';

import { config } from '../config/env.js';
import { withTransaction } from '../config/mongo.js';
import { getRedis } from '../config/redis.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import {
  ChatMessage,
  ChatThread,
  Listing,
  type IChatMessage,
  type IChatThread,
  type ICurrentOffer
} from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { hardBlock, softWarn } from '../utils/chatSafety.js';

import { notificationService } from './notification.service.js';
import { getRealtimeEmitter } from './realtimeEmitter.js';

const threadCursorSchema = z.object({
  updatedAt: z.string().datetime(),
  id: objectIdSchema
});

const messageCursorSchema = z.object({
  createdAt: z.string().datetime(),
  id: objectIdSchema
});

function decodeTimestampCursor(
  raw: string,
  kind: 'thread' | 'message'
): { ts: Date; id: Types.ObjectId } {
  try {
    const obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (kind === 'thread') {
      const parsed = threadCursorSchema.parse(obj);
      return { ts: new Date(parsed.updatedAt), id: new Types.ObjectId(parsed.id) };
    }
    const parsed = messageCursorSchema.parse(obj);
    return { ts: new Date(parsed.createdAt), id: new Types.ObjectId(parsed.id) };
  } catch {
    throw AppError.badRequest('Invalid pagination cursor.', ERROR_CODES.VALIDATION_ERROR);
  }
}

function serializeOffer(offer: ICurrentOffer | null | undefined) {
  if (!offer) return null;
  return {
    offerId: offer.offerId.toString(),
    amount: offer.amount,
    agreedPrice: offer.agreedPrice ?? null,
    proposedBy: offer.proposedBy.toString(),
    status: offer.status,
    expiresAt: new Date(offer.expiresAt).toISOString()
  };
}

function serializeMessage(msg: IChatMessage, currentOffer?: ICurrentOffer | null) {
  return {
    _id: msg._id.toString(),
    threadId: msg.threadId.toString(),
    clientMessageId: msg.clientMessageId,
    senderId: msg.senderId.toString(),
    type: msg.type,
    body: msg.body,
    mediaUrl: msg.mediaUrl ?? null,
    offerAmount: msg.offerAmount ?? null,
    moderationFlag: msg.moderationFlag,
    readAt: msg.readAt ? new Date(msg.readAt).toISOString() : null,
    ...(currentOffer !== undefined ? { currentOffer: serializeOffer(currentOffer) } : {}),
    createdAt: new Date(msg.createdAt).toISOString()
  };
}

function serializeThread(thread: IChatThread) {
  return {
    _id: thread._id.toString(),
    listingId: thread.listingId.toString(),
    buyerId: thread.buyerId.toString(),
    sellerId: thread.sellerId.toString(),
    listingSnapshot: thread.listingSnapshot,
    lastMessage: thread.lastMessage
      ? {
          body: thread.lastMessage.body,
          senderId: thread.lastMessage.senderId.toString(),
          createdAt: new Date(thread.lastMessage.createdAt).toISOString()
        }
      : null,
    unreadCountBuyer: thread.unreadCountBuyer,
    unreadCountSeller: thread.unreadCountSeller,
    currentOffer: serializeOffer(thread.currentOffer),
    isLocked: thread.isLocked,
    lockReason: thread.lockReason ?? null,
    createdAt: new Date(thread.createdAt).toISOString(),
    updatedAt: new Date(thread.updatedAt).toISOString()
  };
}

function isMongoDuplicateError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

function validateOfferBounds(offerAmount: number, listingPrice: number, isNegotiable: boolean): void {
  if (!isNegotiable || listingPrice <= 0) {
    throw AppError.badRequest(
      'Formal price offers are not enabled on this listing.',
      ERROR_CODES.VALIDATION_ERROR,
      [
        {
          field: 'offerAmount',
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'This listing does not accept formal price offers.'
        }
      ]
    );
  }

  const minAllowed = listingPrice * LIMITS.OFFER_MIN_PCT;
  const maxAllowed = listingPrice * LIMITS.OFFER_MAX_PCT;

  if (offerAmount < minAllowed || offerAmount > maxAllowed) {
    throw AppError.badRequest(
      `Offer amount must be between 10% (${Math.ceil(minAllowed)} BDT) and 150% (${Math.floor(maxAllowed)} BDT) of listing price.`,
      ERROR_CODES.VALIDATION_ERROR,
      [
        {
          field: 'offerAmount',
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'Offer amount is outside the allowed 10%–150% range.'
        }
      ]
    );
  }
}

export class ChatService {
  async findOrCreateThread(buyerId: string, listingId: string) {
    const listing = await Listing.findById(listingId).lean();
    if (!listing || listing.status === 'draft') {
      throw AppError.notFound('Listing not found.');
    }

    if (!['active', 'under_review', 'reserved'].includes(listing.status)) {
      throw AppError.gone('Cannot start a chat for an expired, sold, or deleted listing.');
    }

    if (listing.sellerId.toString() === buyerId) {
      throw AppError.forbidden(
        'Sellers cannot initiate a chat thread on their own listing.',
        ERROR_CODES.SELF_INTERACTION_BLOCKED
      );
    }

    const buyerObjId = new Types.ObjectId(buyerId);

    const existing = await ChatThread.findOne({
      listingId: listing._id,
      buyerId: buyerObjId
    });
    if (existing) {
      return { created: false, thread: serializeThread(existing) };
    }

    try {
      const createdThread = await ChatThread.create({
        listingId: listing._id,
        buyerId: buyerObjId,
        sellerId: listing.sellerId,
        listingSnapshot: {
          title: listing.title,
          price: listing.price,
          thumbnail: listing.coverImageUrl,
          status: listing.status
        }
      });

      return { created: true, thread: serializeThread(createdThread) };
    } catch (err) {
      if (isMongoDuplicateError(err)) {
        const refetched = await ChatThread.findOne({
          listingId: listing._id,
          buyerId: buyerObjId
        });
        if (refetched) {
          return { created: false, thread: serializeThread(refetched) };
        }
      }
      throw err;
    }
  }

  async listThreads(userId: string, query: ListChatThreadsQueryDto) {
    const uid = new Types.ObjectId(userId);
    const roleFilter: Record<string, unknown> =
      query.role === 'buying'
        ? { buyerId: uid }
        : query.role === 'selling'
          ? { sellerId: uid }
          : { $or: [{ buyerId: uid }, { sellerId: uid }] };

    const filter: Record<string, unknown> = { ...roleFilter };

    if (query.cursor) {
      const decoded = decodeTimestampCursor(query.cursor, 'thread');
      filter['$and'] = [
        roleFilter,
        {
          $or: [
            { updatedAt: { $lt: decoded.ts } },
            { updatedAt: decoded.ts, _id: { $lt: decoded.id } }
          ]
        }
      ];
      delete filter['buyerId'];
      delete filter['sellerId'];
      delete filter['$or'];
    }

    const rows = await ChatThread.find(filter)
      .sort({ updatedAt: -1, _id: -1 })
      .limit(query.limit + 1);

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

    let nextCursor: string | null = null;
    const lastThread = hasMore ? pageRows.at(-1) : undefined;
    if (lastThread) {
      nextCursor = Buffer.from(
        JSON.stringify({
          updatedAt: lastThread.updatedAt.toISOString(),
          id: lastThread._id.toString()
        }),
        'utf8'
      ).toString('base64url');
    }

    return {
      threads: pageRows.map((t) => serializeThread(t)),
      meta: { nextCursor, hasMore }
    };
  }

  async getMessages(userId: string, threadId: string, query: ListChatMessagesQueryDto) {
    const thread = await ChatThread.findById(threadId);
    if (!thread) {
      throw AppError.notFound('Chat thread not found.');
    }

    const isBuyer = thread.buyerId.toString() === userId;
    const isSeller = thread.sellerId.toString() === userId;
    if (!isBuyer && !isSeller) {
      throw AppError.forbidden('You are not a participant in this chat thread.');
    }

    const filter: Record<string, unknown> = {
      threadId: thread._id,
      deletedAt: null
    };

    if (query.cursor) {
      const decoded = decodeTimestampCursor(query.cursor, 'message');
      filter['$or'] = [
        { createdAt: { $lt: decoded.ts } },
        { createdAt: decoded.ts, _id: { $lt: decoded.id } }
      ];
    }

    const [rows] = await Promise.all([
      ChatMessage.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(query.limit + 1),
      ChatMessage.updateMany(
        {
          threadId: thread._id,
          senderId: { $ne: new Types.ObjectId(userId) },
          readAt: null
        },
        { $set: { readAt: new Date() } }
      ),
      ChatThread.updateOne(
        { _id: thread._id },
        { $set: isBuyer ? { unreadCountBuyer: 0 } : { unreadCountSeller: 0 } }
      )
    ]);

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

    let nextCursor: string | null = null;
    const lastMessage = hasMore ? pageRows.at(-1) : undefined;
    if (lastMessage) {
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: lastMessage.createdAt.toISOString(),
          id: lastMessage._id.toString()
        }),
        'utf8'
      ).toString('base64url');
    }

    return {
      messages: pageRows.map((m) => serializeMessage(m)),
      meta: { nextCursor, hasMore }
    };
  }

  async sendMessage(userId: string, threadId: string, dto: SendMessageDto) {
    const thread = await ChatThread.findById(threadId);
    if (!thread) {
      throw AppError.notFound('Chat thread not found.');
    }

    const isBuyer = thread.buyerId.toString() === userId;
    const isSeller = thread.sellerId.toString() === userId;
    if (!isBuyer && !isSeller) {
      throw AppError.forbidden('You are not a participant in this chat thread.');
    }

    if (thread.isLocked) {
      throw AppError.conflict(
        `This chat thread is locked (${thread.lockReason ?? 'unavailable'}).`
      );
    }

    // Deduplicate retries idempotently via (threadId, clientMessageId)
    const existing = await ChatMessage.findOne({
      threadId: thread._id,
      clientMessageId: dto.clientMessageId
    });
    if (existing) {
      return {
        message: serializeMessage(existing, thread.currentOffer ?? null),
        idempotent: true
      };
    }

    // Synchronous <5ms Chat Safety Filter (hardBlock before any DB write)
    const blockResult = hardBlock(dto.body);
    if (blockResult.blocked) {
      throw AppError.badRequest(
        blockResult.reason === 'URL'
          ? 'External links and domains are not permitted in chat messages.'
          : 'Message contains prohibited language.',
        ERROR_CODES.PROHIBITED_CONTENT_DETECTED,
        [
          {
            field: 'body',
            code: ERROR_CODES.PROHIBITED_CONTENT_DETECTED,
            message: `Blocked by chat safety filter (${blockResult.reason}).`
          }
        ]
      );
    }

    if (dto.type === 'IMAGE') {
      const cdnBase = config.CDN_BASE_URL.replace(/\/+$/, '');
      const expectedPrefix = `${cdnBase}/chat/${threadId}/`;
      if (!dto.mediaUrl || !dto.mediaUrl.startsWith(expectedPrefix)) {
        throw AppError.badRequest(
          'Chat image attachments must originate from our verified CDN folder for this thread.',
          ERROR_CODES.VALIDATION_ERROR,
          [
            {
              field: 'mediaUrl',
              code: ERROR_CODES.VALIDATION_ERROR,
              message: 'Invalid mediaUrl CDN path.'
            }
          ]
        );
      }
    }

    const now = new Date();
    const senderObjId = new Types.ObjectId(userId);
    let nextOffer: ICurrentOffer | undefined;

    if (dto.type === 'OFFER') {
      if (dto.offerAmount === undefined || dto.offerAmount === null) {
        throw AppError.badRequest('offerAmount is required for OFFER messages.');
      }

      const listing = await Listing.findById(thread.listingId).select('status price isNegotiable').lean();
      if (!listing || !['active', 'reserved', 'under_review'].includes(listing.status)) {
        throw AppError.gone('This listing is no longer available for offers.');
      }
      if (listing.status !== 'active') {
        throw AppError.conflict('Listing is currently reserved or under review and cannot accept new offers.');
      }

      validateOfferBounds(dto.offerAmount, listing.price, listing.isNegotiable);

      if (
        thread.currentOffer?.status === 'pending' &&
        thread.currentOffer.proposedBy.toString() !== userId &&
        thread.currentOffer.expiresAt.getTime() > now.getTime()
      ) {
        throw AppError.conflict(
          'There is already an active pending offer from the other party. Please accept, reject, or counter it.'
        );
      }

      nextOffer = {
        offerId: new Types.ObjectId(),
        amount: dto.offerAmount,
        agreedPrice: null,
        proposedBy: senderObjId,
        status: 'pending',
        expiresAt: new Date(now.getTime() + LIMITS.OFFER_TTL_HOURS * 60 * 60 * 1000)
      };
    }

    const moderationFlag = softWarn(dto.body);
    let createdMsg: IChatMessage;

    try {
      createdMsg = await ChatMessage.create({
        threadId: thread._id,
        clientMessageId: dto.clientMessageId,
        senderId: senderObjId,
        type: dto.type,
        body: dto.body,
        mediaUrl: dto.type === 'IMAGE' ? dto.mediaUrl ?? null : null,
        offerAmount: dto.type === 'OFFER' ? dto.offerAmount ?? null : null,
        moderationFlag
      });
    } catch (err) {
      if (isMongoDuplicateError(err)) {
        const refetched = await ChatMessage.findOne({
          threadId: thread._id,
          clientMessageId: dto.clientMessageId
        });
        if (refetched) {
          return {
            message: serializeMessage(refetched, thread.currentOffer ?? null),
            idempotent: true
          };
        }
      }
      throw err;
    }

    const unreadInc = isBuyer ? { unreadCountSeller: 1 } : { unreadCountBuyer: 1 };
    const threadUpdate: Record<string, unknown> = {
      $set: {
        lastMessage: {
          body: dto.body,
          senderId: senderObjId,
          createdAt: createdMsg.createdAt
        },
        ...(nextOffer ? { currentOffer: nextOffer } : {})
      },
      $inc: unreadInc
    };

    const updatedThread = await ChatThread.findByIdAndUpdate(thread._id, threadUpdate, {
      new: true
    });

    const recipientId = isBuyer ? thread.sellerId.toString() : thread.buyerId.toString();
    const formatted = serializeMessage(
      createdMsg,
      nextOffer ? nextOffer : updatedThread?.currentOffer ?? null
    );

    await getRealtimeEmitter().emitNewMessage(threadId, formatted);

    if (nextOffer) {
      await Promise.all([
        getQueueProducer().enqueue(
          QUEUE_NAMES.OFFER_EXPIRY,
          'expire_offer',
          { threadId, offerId: nextOffer.offerId.toString() },
          {
            delay: LIMITS.OFFER_TTL_HOURS * 60 * 60 * 1000,
            jobId: `offer:${nextOffer.offerId.toString()}`
          }
        ),
        notificationService.notify(recipientId, 'OFFER_RECEIVED', {
          title: 'New price offer received',
          body: `You received an offer of ${nextOffer.amount.toLocaleString('en-US')} BDT for ${thread.listingSnapshot.title}.`,
          data: {
            threadId,
            listingId: thread.listingId.toString(),
            offerId: nextOffer.offerId.toString(),
            amount: nextOffer.amount
          }
        })
      ]);
    } else {
      const isOnline = await getRedis().sismember('online_users', recipientId);
      await notificationService.notify(
        recipientId,
        'NEW_MESSAGE',
        {
          title: `New message on ${thread.listingSnapshot.title}`,
          body: dto.body.slice(0, 140),
          data: {
            threadId,
            listingId: thread.listingId.toString(),
            messageId: formatted._id
          }
        },
        isOnline ? ['in_app'] : ['in_app', 'push']
      );
    }

    return {
      message: formatted,
      idempotent: false
    };
  }

  async respondToOffer(
    userId: string,
    threadId: string,
    offerId: string,
    dto: RespondToOfferDto
  ) {
    const thread = await ChatThread.findById(threadId);
    if (!thread) {
      throw AppError.notFound('Chat thread not found.');
    }

    const isBuyer = thread.buyerId.toString() === userId;
    const isSeller = thread.sellerId.toString() === userId;
    if (!isBuyer && !isSeller) {
      throw AppError.forbidden('You are not a participant in this chat thread.');
    }

    if (thread.isLocked) {
      throw AppError.conflict('This chat thread is locked.');
    }

    if (!thread.currentOffer || thread.currentOffer.offerId.toString() !== offerId) {
      throw AppError.notFound('Offer not found on this chat thread.');
    }

    if (thread.currentOffer.status !== 'pending') {
      throw AppError.conflict(`Offer is already '${thread.currentOffer.status}'.`);
    }

    const now = new Date();
    if (new Date(thread.currentOffer.expiresAt).getTime() <= now.getTime()) {
      await ChatThread.updateOne(
        { _id: thread._id, 'currentOffer.offerId': thread.currentOffer.offerId },
        { $set: { 'currentOffer.status': 'expired' } }
      );
      throw AppError.conflict('This offer has expired.');
    }

    if (thread.currentOffer.proposedBy.toString() === userId) {
      throw AppError.forbidden(
        'You cannot accept, reject, or counter your own offer.',
        ERROR_CODES.SELF_INTERACTION_BLOCKED
      );
    }

    const proposerId = thread.currentOffer.proposedBy.toString();
    const offerObjId = new Types.ObjectId(offerId);
    const emitter = getRealtimeEmitter();
    const queue = getQueueProducer();

    if (dto.action === 'REJECT') {
      const updated = await ChatThread.findOneAndUpdate(
        {
          _id: thread._id,
          'currentOffer.offerId': offerObjId,
          'currentOffer.status': 'pending'
        },
        {
          $set: { 'currentOffer.status': 'rejected' },
          $inc: proposerId === thread.buyerId.toString() ? { unreadCountBuyer: 1 } : { unreadCountSeller: 1 }
        },
        { new: true }
      );

      if (!updated) {
        throw AppError.conflict('Offer state changed concurrently.');
      }

      const sysBody = `Offer of ${thread.currentOffer.amount.toLocaleString('en-US')} BDT was declined.`;
      const sysMsg = await ChatMessage.create({
        threadId: thread._id,
        clientMessageId: `system-reject-${offerId}-${now.getTime()}`,
        senderId: new Types.ObjectId(userId),
        type: 'SYSTEM',
        body: sysBody,
        moderationFlag: 'CLEAN'
      });

      await ChatThread.updateOne(
        { _id: thread._id },
        { $set: { lastMessage: { body: sysBody, senderId: sysMsg.senderId, createdAt: sysMsg.createdAt } } }
      );

      await Promise.all([
        notificationService.notify(proposerId, 'OFFER_UPDATED', {
          title: 'Offer declined',
          body: sysBody,
          data: { threadId, offerId, status: 'rejected' }
        }),
        emitter.emitOfferUpdated(threadId, {
          threadId,
          currentOffer: serializeOffer(updated.currentOffer),
          listingStatus: updated.listingSnapshot.status
        }),
        emitter.emitNewMessage(threadId, serializeMessage(sysMsg))
      ]);

      return {
        threadId,
        offerId,
        offerStatus: 'rejected',
        listingStatus: updated.listingSnapshot.status
      };
    }

    if (dto.action === 'COUNTER') {
      const listing = await Listing.findById(thread.listingId).select('status price isNegotiable').lean();
      if (!listing || !['active', 'reserved', 'under_review'].includes(listing.status)) {
        throw AppError.gone('Listing is no longer available.');
      }
      if (listing.status !== 'active') {
        throw AppError.conflict('Listing is no longer active for counter-offers.');
      }

      validateOfferBounds(dto.counterAmount, listing.price, listing.isNegotiable);

      const counterOffer: ICurrentOffer = {
        offerId: new Types.ObjectId(),
        amount: dto.counterAmount,
        agreedPrice: null,
        proposedBy: new Types.ObjectId(userId),
        status: 'pending',
        expiresAt: new Date(now.getTime() + LIMITS.OFFER_TTL_HOURS * 60 * 60 * 1000)
      };

      const updated = await ChatThread.findOneAndUpdate(
        {
          _id: thread._id,
          'currentOffer.offerId': offerObjId,
          'currentOffer.status': 'pending'
        },
        {
          $set: { currentOffer: counterOffer },
          $inc: proposerId === thread.buyerId.toString() ? { unreadCountBuyer: 1 } : { unreadCountSeller: 1 }
        },
        { new: true }
      );

      if (!updated) {
        throw AppError.conflict('Offer state changed concurrently.');
      }

      const offerBody = `Counter-offer: ${dto.counterAmount.toLocaleString('en-US')} BDT`;
      const counterMsg = await ChatMessage.create({
        threadId: thread._id,
        clientMessageId: `offer-counter-${counterOffer.offerId.toString()}`,
        senderId: new Types.ObjectId(userId),
        type: 'OFFER',
        body: offerBody,
        offerAmount: dto.counterAmount,
        moderationFlag: 'CLEAN'
      });

      await ChatThread.updateOne(
        { _id: thread._id },
        { $set: { lastMessage: { body: offerBody, senderId: counterMsg.senderId, createdAt: counterMsg.createdAt } } }
      );

      await Promise.all([
        notificationService.notify(proposerId, 'OFFER_UPDATED', {
          title: 'New counter-offer received',
          body: offerBody,
          data: {
            threadId,
            offerId: counterOffer.offerId.toString(),
            status: 'pending',
            amount: dto.counterAmount
          }
        }),
        emitter.emitOfferUpdated(threadId, {
          threadId,
          currentOffer: serializeOffer(counterOffer),
          listingStatus: 'active'
        }),
        emitter.emitNewMessage(threadId, serializeMessage(counterMsg, counterOffer)),
        queue.enqueue(
          QUEUE_NAMES.OFFER_EXPIRY,
          'expire_offer',
          { threadId, offerId: counterOffer.offerId.toString() },
          {
            delay: LIMITS.OFFER_TTL_HOURS * 60 * 60 * 1000,
            jobId: `offer:${counterOffer.offerId.toString()}`
          }
        )
      ]);

      return {
        threadId,
        offerId: counterOffer.offerId.toString(),
        offerStatus: 'pending',
        counterAmount: dto.counterAmount,
        listingStatus: 'active'
      };
    }

    // action === 'ACCEPT': Execute database.md §7.2 acceptOfferAtomic transaction
    const agreedAmount = thread.currentOffer.amount;

    interface AcceptTxResult {
      newListingVersion: number;
      acceptedOffer: ICurrentOffer;
      acceptedSysMsg: Record<string, unknown>;
      supersededThreads: Array<{
        threadId: string;
        buyerId: string;
        offer: ICurrentOffer | null;
        sysMsg: Record<string, unknown>;
      }>;
    }

    const txResult = await withTransaction<AcceptTxResult>(async (session) => {
      const reservedListing = await Listing.findOneAndUpdate(
        {
          _id: thread.listingId,
          sellerId: thread.sellerId,
          status: 'active',
          __v: dto.expectedListingVersion
        },
        {
          $set: {
            status: 'reserved',
            reservedBuyerId: thread.buyerId
          },
          $inc: { __v: 1 }
        },
        { session, new: true }
      );

      if (!reservedListing) {
        throw AppError.conflict(
          'Listing is no longer active or was modified concurrently.',
          ERROR_CODES.CONFLICT_409
        );
      }

      const updatedThread = await ChatThread.findOneAndUpdate(
        {
          _id: thread._id,
          'currentOffer.offerId': offerObjId,
          'currentOffer.status': 'pending'
        },
        {
          $set: {
            'currentOffer.status': 'accepted',
            'currentOffer.agreedPrice': agreedAmount,
            'listingSnapshot.status': 'reserved'
          }
        },
        { session, new: true }
      );

      if (!updatedThread || !updatedThread.currentOffer) {
        throw AppError.conflict('Offer is no longer pending.', ERROR_CODES.CONFLICT_409);
      }

      const competingPending = await ChatThread.find({
        listingId: thread.listingId,
        _id: { $ne: thread._id },
        'currentOffer.status': 'pending'
      })
        .select('_id buyerId currentOffer')
        .session(session);

      // Supersede competing pending offers on all other threads for this listing
      if (competingPending.length > 0) {
        await ChatThread.updateMany(
          {
            listingId: thread.listingId,
            _id: { $ne: thread._id },
            'currentOffer.status': 'pending'
          },
          {
            $set: {
              'currentOffer.status': 'superseded',
              'listingSnapshot.status': 'reserved'
            }
          },
          { session }
        );
      }

      // Sync listingSnapshot.status across any remaining threads without pending offers
      await ChatThread.updateMany(
        {
          listingId: thread.listingId,
          _id: { $ne: thread._id }
        },
        { $set: { 'listingSnapshot.status': 'reserved' } },
        { session }
      );

      const acceptBody = `Offer of ${agreedAmount.toLocaleString('en-US')} BDT accepted. Listing is now reserved.`;
      const [accMsg] = await ChatMessage.create(
        [
          {
            threadId: thread._id,
            clientMessageId: `system-accept-${offerId}`,
            senderId: thread.sellerId,
            type: 'SYSTEM',
            body: acceptBody,
            moderationFlag: 'CLEAN'
          }
        ],
        { session }
      );

      if (!accMsg) {
        throw AppError.fromCode(ERROR_CODES.INTERNAL_SERVER_ERROR, 'Failed to create system message.');
      }

      await ChatThread.updateOne(
        { _id: thread._id },
        { $set: { lastMessage: { body: acceptBody, senderId: thread.sellerId, createdAt: accMsg.createdAt } } },
        { session }
      );

      const supersededThreads: AcceptTxResult['supersededThreads'] = [];
      const supBody = 'Your pending offer was superseded because another offer on this listing was accepted.';

      for (const comp of competingPending) {
        const [supMsg] = await ChatMessage.create(
          [
            {
              threadId: comp._id,
              clientMessageId: `system-superseded-${comp._id.toString()}-${offerId}`,
              senderId: thread.sellerId,
              type: 'SYSTEM',
              body: supBody,
              moderationFlag: 'CLEAN'
            }
          ],
          { session }
        );

        await ChatThread.updateOne(
          { _id: comp._id },
          {
            $set: {
              lastMessage: {
                body: supBody,
                senderId: thread.sellerId,
                createdAt: supMsg ? supMsg.createdAt : now
              }
            }
          },
          { session }
        );

        if (comp.currentOffer) {
          comp.currentOffer.status = 'superseded';
        }
        if (supMsg) {
          supersededThreads.push({
            threadId: comp._id.toString(),
            buyerId: comp.buyerId.toString(),
            offer: comp.currentOffer ?? null,
            sysMsg: serializeMessage(supMsg)
          });
        }
      }

      return {
        newListingVersion: reservedListing.__v,
        acceptedOffer: updatedThread.currentOffer,
        acceptedSysMsg: serializeMessage(accMsg),
        supersededThreads
      };
    }, 5);

    const acceptNotifBody = `Offer of ${agreedAmount.toLocaleString('en-US')} BDT accepted. Listing is now reserved.`;
    const supNotifBody =
      'Your pending offer was superseded because another offer on this listing was accepted.';

    await Promise.all([
      emitter.emitOfferUpdated(threadId, {
        threadId,
        currentOffer: serializeOffer(txResult.acceptedOffer),
        listingStatus: 'reserved'
      }),
      emitter.emitNewMessage(threadId, txResult.acceptedSysMsg),
      notificationService.notify(proposerId, 'OFFER_UPDATED', {
        title: 'Offer accepted!',
        body: acceptNotifBody,
        data: { threadId, offerId, status: 'accepted', listingId: thread.listingId.toString() }
      }),
      ...txResult.supersededThreads.flatMap((sup) => [
        emitter.emitOfferUpdated(sup.threadId, {
          threadId: sup.threadId,
          currentOffer: serializeOffer(sup.offer),
          listingStatus: 'reserved'
        }),
        emitter.emitNewMessage(sup.threadId, sup.sysMsg),
        notificationService.notify(sup.buyerId, 'OFFER_UPDATED', {
          title: 'Offer superseded',
          body: supNotifBody,
          data: {
            threadId: sup.threadId,
            status: 'superseded',
            listingId: thread.listingId.toString()
          }
        })
      ])
    ]);

    return {
      threadId,
      offerId,
      offerStatus: 'accepted',
      listingStatus: 'reserved',
      reservedBuyerId: thread.buyerId.toString(),
      newListingVersion: txResult.newListingVersion
    };
  }
}

export const chatService = new ChatService();
