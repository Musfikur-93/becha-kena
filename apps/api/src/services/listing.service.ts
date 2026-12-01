import crypto from 'node:crypto';

import {
  containsProhibitedContactOrUrl,
  ERROR_CODES,
  LIMITS,
  QUOTA_COUNTING_STATUSES,
  type ApiErrorDetail,
  type CreateListingDto,
  type UpdateListingDto
} from '@becha-kena/shared';

import { withTransaction } from '../config/mongo.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import {
  ChatMessage,
  ChatThread,
  Listing,
  ListingImage,
  User,
  type ICategoryAttribute,
  type IListing,
  type IListingImageEmbedded
} from '../models/index.js';
import { AppError } from '../utils/AppError.js';

import { categoryService } from './category.service.js';
import { geoService } from './geo.service.js';
import { notificationService } from './notification.service.js';
import { getRealtimeEmitter } from './realtimeEmitter.js';

export function validateCategoryAttributes(
  schema: ICategoryAttribute[],
  rawAttributes: Record<string, unknown>
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  const details: ApiErrorDetail[] = [];

  for (const attr of schema) {
    const val = rawAttributes[attr.key];
    if (val === undefined || val === null || val === '') {
      if (attr.required) {
        details.push({
          field: `attributes.${attr.key}`,
          code: 'REQUIRED_ATTRIBUTE',
          message: `Attribute '${attr.label}' (${attr.key}) is required for this category.`
        });
      }
      continue;
    }

    if (attr.type === 'number') {
      const num = typeof val === 'number' ? val : Number(val);
      if (typeof val === 'boolean' || Number.isNaN(num) || !Number.isFinite(num)) {
        details.push({
          field: `attributes.${attr.key}`,
          code: 'INVALID_ATTRIBUTE_TYPE',
          message: `Attribute '${attr.key}' must be a valid number.`
        });
        continue;
      }
      sanitized[attr.key] = num;
    } else if (attr.type === 'boolean') {
      if (typeof val !== 'boolean') {
        details.push({
          field: `attributes.${attr.key}`,
          code: 'INVALID_ATTRIBUTE_TYPE',
          message: `Attribute '${attr.key}' must be a boolean.`
        });
        continue;
      }
      sanitized[attr.key] = val;
    } else if (attr.type === 'select') {
      if (typeof val !== 'string' || (attr.options && !attr.options.includes(val))) {
        details.push({
          field: `attributes.${attr.key}`,
          code: 'INVALID_ATTRIBUTE_OPTION',
          message: `Attribute '${attr.key}' must be one of: ${(attr.options ?? []).join(', ')}.`
        });
        continue;
      }
      sanitized[attr.key] = val;
    } else {
      if (typeof val !== 'string') {
        details.push({
          field: `attributes.${attr.key}`,
          code: 'INVALID_ATTRIBUTE_TYPE',
          message: `Attribute '${attr.key}' must be a string.`
        });
        continue;
      }
      if (containsProhibitedContactOrUrl(val)) {
        details.push({
          field: `attributes.${attr.key}`,
          code: 'PROHIBITED_CONTENT',
          message: `Attribute '${attr.key}' cannot contain phone numbers or URLs.`
        });
        continue;
      }
      sanitized[attr.key] = val.trim();
    }
  }

  if (details.length > 0) {
    throw AppError.badRequest(
      'Invalid category-specific attributes.',
      ERROR_CODES.VALIDATION_ERROR,
      details
    );
  }

  // Unknown keys outside category.attributeSchema are deliberately omitted (stripped)
  return sanitized;
}

export function assertListingContentSafe(title?: string, description?: string): void {
  const details: ApiErrorDetail[] = [];

  if (title !== undefined && containsProhibitedContactOrUrl(title)) {
    details.push({
      field: 'title',
      code: 'PROHIBITED_PHONE_OR_URL',
      message: 'Listing title cannot contain phone numbers or external URLs (VAL-03).'
    });
  }

  if (description !== undefined && containsProhibitedContactOrUrl(description)) {
    details.push({
      field: 'description',
      code: 'PROHIBITED_PHONE_OR_URL',
      message: 'Listing description cannot contain phone numbers or external URLs (VAL-03).'
    });
  }

  if (details.length > 0) {
    throw AppError.badRequest(
      'Listing content contains prohibited phone numbers or external links.',
      ERROR_CODES.PROHIBITED_CONTENT_DETECTED,
      details
    );
  }
}

export function assertCategoryPriceFloor(
  condition: string,
  price: number,
  category: { minPriceBDT: number; maxPriceBDT?: number | null; name: string }
): void {
  if (condition === 'free') {
    if (price !== 0) {
      throw AppError.badRequest(
        'Free / Giveaway listings must have price strictly set to 0 BDT.',
        ERROR_CODES.VALIDATION_ERROR,
        [{ field: 'price', code: 'FREE_PRICE_MUST_BE_ZERO', message: 'Price must be 0 BDT.' }]
      );
    }
    return;
  }

  const floor = Math.max(LIMITS.PRICE_MIN_BDT, category.minPriceBDT);
  if (price < floor) {
    throw AppError.badRequest(
      `Minimum price for ${category.name} is ৳${floor}.`,
      ERROR_CODES.PRICE_BELOW_CATEGORY_FLOOR,
      [
        {
          field: 'price',
          code: ERROR_CODES.PRICE_BELOW_CATEGORY_FLOOR,
          message: `Price must be at least ${floor} BDT (minPriceBDT=${category.minPriceBDT}).`
        }
      ]
    );
  }

  if (category.maxPriceBDT != null && category.maxPriceBDT > 0 && price > category.maxPriceBDT) {
    throw AppError.badRequest(
      `Maximum price for ${category.name} is ৳${category.maxPriceBDT}.`,
      ERROR_CODES.VALIDATION_ERROR,
      [
        {
          field: 'price',
          code: 'PRICE_ABOVE_CATEGORY_CEILING',
          message: `Price cannot exceed ${category.maxPriceBDT} BDT.`
        }
      ]
    );
  }
}

export class ListingService {
  async create(sellerId: string, dto: CreateListingDto) {
    assertListingContentSafe(dto.title, dto.description);

    const seller = await User.findById(sellerId);
    if (!seller || seller.status !== 'active') {
      throw AppError.forbidden('Account is not active.', ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED);
    }
    if (!seller.sellerProfile.isSellerVerified) {
      throw AppError.forbidden(
        'Porichoy NID e-KYC verification is required to publish listings.',
        ERROR_CODES.FORBIDDEN_KYC_REQUIRED
      );
    }

    const category = await categoryService.getLeafForListing(dto.categoryId);
    assertCategoryPriceFloor(dto.condition, dto.price, category);

    const sanitizedAttributes = validateCategoryAttributes(
      category.attributeSchema,
      dto.attributes ?? {}
    );

    // Resolve coordinates (GPS or Bangladesh Thana centroid)
    let coordinates: [number, number];
    const resolvedAddress = { ...dto.address };
    if (dto.location) {
      coordinates = [dto.location.longitude, dto.location.latitude];
    } else {
      coordinates = geoService.thanaCentroid(
        dto.address.division,
        dto.address.district,
        dto.address.thana
      );
    }

    const contactPhone = dto.contactPhone ?? seller.phoneNumber;

    // Validate ownership & orphan state of uploaded ListingImage records
    const uniqueImageIds = Array.from(new Set(dto.images.map((i) => i.imageId)));
    if (uniqueImageIds.length !== dto.images.length) {
      throw AppError.badRequest(
        'Duplicate imageId entries are not allowed.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const imageDocs = await ListingImage.find({
      _id: { $in: uniqueImageIds },
      uploadedBy: seller._id,
      listingId: null
    });

    if (imageDocs.length !== uniqueImageIds.length) {
      throw AppError.badRequest(
        'One or more listing images were not found, already used, or belong to another user.',
        ERROR_CODES.VALIDATION_ERROR,
        [{ field: 'images', code: 'INVALID_IMAGE_IDS', message: 'Invalid listing image references.' }]
      );
    }

    const imageMap = new Map(imageDocs.map((doc) => [doc._id.toString(), doc]));
    const embeddedImages: IListingImageEmbedded[] = [...dto.images]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((item, idx) => {
        const doc = imageMap.get(item.imageId);
        if (!doc) {
          throw AppError.badRequest('Invalid listing image.', ERROR_CODES.VALIDATION_ERROR);
        }
        return {
          cdnUrl: doc.cdnUrl,
          r2Key: doc.r2Key,
          sortOrder: idx,
          ocrFlagged: doc.ocrFlagged
        };
      });

    const coverImage = embeddedImages[0];
    if (!coverImage) {
      throw AppError.badRequest('Listings require at least 2 images.', ERROR_CODES.VALIDATION_ERROR);
    }

    const anyOcrFlagged = embeddedImages.some((img) => img.ocrFlagged);
    const initialStatus = anyOcrFlagged ? 'under_review' : 'active';
    const expiresAt = new Date(Date.now() + LIMITS.LISTING_TTL_DAYS * 24 * 60 * 60 * 1000);

    const { listing, updatedActiveCount } = await withTransaction(async (session) => {
      const updatedUser = await User.findOneAndUpdate(
        {
          _id: seller._id,
          activeListingCount: { $lt: LIMITS.LISTING_QUOTA },
          status: 'active',
          'sellerProfile.isSellerVerified': true
        },
        { $inc: { activeListingCount: 1 } },
        { session, new: true }
      );

      if (!updatedUser) {
        throw AppError.unprocessable(
          `Maximum of ${LIMITS.LISTING_QUOTA} active free listings reached. Please delete or mark an existing listing as sold.`,
          ERROR_CODES.QUOTA_EXCEEDED,
          [
            {
              field: 'activeListingCount',
              code: ERROR_CODES.QUOTA_EXCEEDED,
              message: `Max allowed active listings is ${LIMITS.LISTING_QUOTA}.`
            }
          ]
        );
      }

      const [createdListing] = await Listing.create(
        [
          {
            sellerId: seller._id,
            categoryId: category._id,
            title: dto.title,
            description: dto.description,
            condition: dto.condition,
            price: dto.price,
            isNegotiable: dto.isNegotiable ?? true,
            contactPhone,
            location: { type: 'Point', coordinates },
            address: resolvedAddress,
            attributes: sanitizedAttributes,
            images: embeddedImages,
            coverImageUrl: coverImage.cdnUrl,
            sellerSnapshot: {
              displayName: updatedUser.sellerProfile.displayName ?? 'Verified Seller',
              isSellerVerified: true,
              trustScore: updatedUser.trustScore,
              avatarUrl: updatedUser.sellerProfile.avatarUrl ?? null
            },
            status: initialStatus,
            expiresAt
          }
        ],
        { session }
      );

      if (!createdListing) {
        throw AppError.fromCode(ERROR_CODES.INTERNAL_SERVER_ERROR, 'Failed to create listing.');
      }

      await Promise.all(
        embeddedImages.map((img, idx) =>
          ListingImage.updateOne(
            { r2Key: img.r2Key },
            { $set: { listingId: createdListing._id, sortOrder: idx } },
            { session }
          )
        )
      );

      return {
        listing: createdListing,
        updatedActiveCount: updatedUser.activeListingCount
      };
    });

    return {
      _id: listing._id.toString(),
      status: listing.status,
      activeListingCount: updatedActiveCount,
      remainingQuota: Math.max(0, LIMITS.LISTING_QUOTA - updatedActiveCount),
      expiresAt: listing.expiresAt.toISOString()
    };
  }

  async update(sellerId: string, listingId: string, dto: UpdateListingDto) {
    assertListingContentSafe(dto.title, dto.description);

    const listing = await Listing.findById(listingId);
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }
    if (listing.sellerId.toString() !== sellerId) {
      throw AppError.forbidden('You do not own this listing.');
    }
    if (!['active', 'under_review', 'draft'].includes(listing.status)) {
      throw AppError.conflict(
        `Cannot edit a listing while status is '${listing.status}'.`
      );
    }

    const targetCategoryId = dto.categoryId ?? listing.categoryId.toString();
    const category = await categoryService.getLeafForListing(targetCategoryId);
    const targetCondition = dto.condition ?? listing.condition;
    const targetPrice = dto.price ?? listing.price;
    assertCategoryPriceFloor(targetCondition, targetPrice, category);

    const currentAttrs =
      listing.attributes instanceof Map
        ? Object.fromEntries(listing.attributes.entries())
        : ((listing.attributes as unknown as Record<string, unknown>) ?? {});
    const targetAttributes =
      dto.attributes !== undefined || dto.categoryId !== undefined
        ? validateCategoryAttributes(category.attributeSchema, dto.attributes ?? currentAttrs)
        : undefined;

    let resolvedNewImages: IListingImageEmbedded[] | undefined;
    let imagesChanged = false;
    if (dto.images !== undefined) {
      const uniqueIds = Array.from(new Set(dto.images.map((i) => i.imageId)));
      if (uniqueIds.length !== dto.images.length) {
        throw AppError.badRequest(
          'Duplicate imageId entries are not allowed.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      const validDocs = await ListingImage.find({
        _id: { $in: uniqueIds },
        uploadedBy: listing.sellerId,
        $or: [{ listingId: null }, { listingId: listing._id }]
      });
      if (validDocs.length !== uniqueIds.length) {
        throw AppError.badRequest(
          'One or more listing images are invalid or do not belong to you.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      const docMap = new Map(validDocs.map((d) => [d._id.toString(), d]));
      resolvedNewImages = [...dto.images]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((item, idx) => {
          const d = docMap.get(item.imageId);
          if (!d) throw AppError.badRequest('Invalid listing image.', ERROR_CODES.VALIDATION_ERROR);
          return {
            cdnUrl: d.cdnUrl,
            r2Key: d.r2Key,
            sortOrder: idx,
            ocrFlagged: d.ocrFlagged
          };
        });

      const oldKeys = listing.images.map((i) => i.r2Key).join(',');
      const newKeys = resolvedNewImages.map((i) => i.r2Key).join(',');
      imagesChanged = oldKeys !== newKeys;
    }

    const titleChanged = dto.title !== undefined && dto.title !== listing.title;
    const categoryChanged =
      dto.categoryId !== undefined && dto.categoryId !== listing.categoryId.toString();
    const priceChangedTooMuch =
      dto.price !== undefined &&
      ((listing.price === 0 && dto.price !== 0) ||
        (listing.price > 0 && Math.abs(dto.price - listing.price) / listing.price > 0.3));

    const triggersReModeration =
      titleChanged || categoryChanged || imagesChanged || priceChangedTooMuch;

    const currentVersion = listing.__v ?? 0;

    if (triggersReModeration) {
      const pendingRevision: Record<string, unknown> = {};
      if (dto.categoryId !== undefined) pendingRevision['categoryId'] = dto.categoryId;
      if (dto.title !== undefined) pendingRevision['title'] = dto.title;
      if (dto.description !== undefined) pendingRevision['description'] = dto.description;
      if (dto.condition !== undefined) pendingRevision['condition'] = dto.condition;
      if (dto.price !== undefined) pendingRevision['price'] = dto.price;
      if (dto.isNegotiable !== undefined) pendingRevision['isNegotiable'] = dto.isNegotiable;
      if (dto.contactPhone !== undefined) pendingRevision['contactPhone'] = dto.contactPhone;
      if (targetAttributes !== undefined) pendingRevision['attributes'] = targetAttributes;
      if (resolvedNewImages !== undefined && resolvedNewImages[0]) {
        pendingRevision['images'] = resolvedNewImages;
        pendingRevision['coverImageUrl'] = resolvedNewImages[0].cdnUrl;
      }

      const updated = await Listing.findOneAndUpdate(
        {
          _id: listing._id,
          sellerId: listing.sellerId,
          __v: currentVersion,
          status: { $in: ['active', 'under_review', 'draft'] }
        },
        {
          $set: {
            status: 'under_review',
            pendingRevision,
            moderationEscalatedAt: null
          },
          $inc: { __v: 1 }
        },
        { new: true }
      );

      if (!updated) {
        throw AppError.conflict(
          'Listing was modified concurrently. Please refresh and try again.'
        );
      }

      await getQueueProducer().enqueue(QUEUE_NAMES.LISTING_MODERATION, 'moderate-listing-edit', {
        listingId: updated._id.toString()
      });

      await notificationService.notify(
        listing.sellerId,
        'LISTING_UNDER_REVIEW',
        {
          title: 'Listing Update Under Review',
          body: 'Your listing update is under brief safety review (usually < 5 minutes).',
          data: { listingId: updated._id.toString() }
        },
        ['in_app']
      );

      return {
        _id: updated._id.toString(),
        status: updated.status,
        triggeredReModeration: true,
        message: 'Your listing update is under brief safety review (usually < 5 minutes).'
      };
    }

    // Minor non-risk edits apply immediately
    const directSet: Record<string, unknown> = {};
    if (dto.description !== undefined) directSet['description'] = dto.description;
    if (dto.condition !== undefined) directSet['condition'] = dto.condition;
    if (dto.price !== undefined) directSet['price'] = dto.price;
    if (dto.isNegotiable !== undefined) directSet['isNegotiable'] = dto.isNegotiable;
    if (dto.contactPhone !== undefined) directSet['contactPhone'] = dto.contactPhone;
    if (targetAttributes !== undefined) directSet['attributes'] = targetAttributes;

    const updated = await Listing.findOneAndUpdate(
      {
        _id: listing._id,
        sellerId: listing.sellerId,
        __v: currentVersion,
        status: { $in: ['active', 'under_review', 'draft'] }
      },
      {
        $set: directSet,
        $inc: { __v: 1 }
      },
      { new: true }
    );

    if (!updated) {
      throw AppError.conflict('Listing was modified concurrently. Please refresh and try again.');
    }

    return {
      _id: updated._id.toString(),
      status: updated.status,
      triggeredReModeration: false,
      message: 'Listing updated successfully.'
    };
  }

  async remove(
    sellerId: string,
    listingId: string,
    options: { lockReason?: string; bypassOwnerCheck?: boolean } = {}
  ) {
    const lockReason = options.lockReason ?? 'LISTING_DELETED_BY_SELLER';
    const deletedAt = new Date();

    const { updatedActiveCount, affectedThreads } = await withTransaction(async (session) => {
      const listing = await Listing.findById(listingId).session(session);
      if (!listing) {
        throw AppError.notFound('Listing not found.');
      }
      if (!options.bypassOwnerCheck && listing.sellerId.toString() !== sellerId) {
        throw AppError.forbidden('You do not own this listing.');
      }
      if (listing.status === 'deleted') {
        throw AppError.gone('This listing has already been deleted.');
      }

      const countsForQuota = (QUOTA_COUNTING_STATUSES as readonly string[]).includes(
        listing.status
      );

      listing.status = 'deleted';
      listing.deletedAt = deletedAt;
      listing.pendingRevision = null;
      await listing.save({ session });

      let newActiveCount: number;
      if (countsForQuota) {
        const decUser = await User.findOneAndUpdate(
          { _id: listing.sellerId, activeListingCount: { $gt: 0 } },
          { $inc: { activeListingCount: -1 } },
          { session, new: true }
        );
        newActiveCount = decUser?.activeListingCount ?? 0;
      } else {
        const owner = await User.findById(listing.sellerId).session(session);
        newActiveCount = owner?.activeListingCount ?? 0;
      }

      const threads = await ChatThread.find({ listingId: listing._id, isLocked: false })
        .select('_id buyerId')
        .session(session);

      if (threads.length > 0) {
        const threadIds = threads.map((t) => t._id);
        await ChatThread.updateMany(
          { _id: { $in: threadIds } },
          {
            $set: {
              isLocked: true,
              lockReason,
              'listingSnapshot.status': 'deleted'
            }
          },
          { session }
        );

        await ChatThread.updateMany(
          { _id: { $in: threadIds }, 'currentOffer.status': 'pending' },
          { $set: { 'currentOffer.status': 'superseded' } },
          { session }
        );

        await ChatMessage.insertMany(
          threadIds.map((threadId) => ({
            threadId,
            clientMessageId: crypto.randomUUID(),
            senderId: listing.sellerId,
            type: 'SYSTEM' as const,
            body:
              lockReason === 'LISTING_REMOVED_BY_MODERATOR'
                ? 'This listing was removed by Becha-Kena moderation.'
                : 'This listing has been removed by the seller.',
            moderationFlag: 'CLEAN' as const
          })),
          { session }
        );
      }

      return {
        updatedActiveCount: newActiveCount,
        affectedThreads: threads.map((t) => ({
          threadId: t._id.toString(),
          buyerId: t.buyerId.toString()
        }))
      };
    });

    const emitter = getRealtimeEmitter();
    await Promise.all(
      affectedThreads.map(async (t) => {
        await emitter.emitThreadLocked(t.threadId, {
          threadId: t.threadId,
          isLocked: true,
          lockReason
        });
        await notificationService.notify(
          t.buyerId,
          'LISTING_UNAVAILABLE',
          {
            title: 'Listing No Longer Available',
            body: 'This listing is no longer available.',
            data: { listingId, threadId: t.threadId }
          },
          ['in_app', 'push']
        );
      })
    );

    return {
      _id: listingId,
      status: 'deleted',
      activeListingCount: updatedActiveCount,
      lockedChatThreadsCount: affectedThreads.length
    };
  }

  async renew(sellerId: string, listingId: string) {
    const newExpiresAt = new Date(Date.now() + LIMITS.LISTING_TTL_DAYS * 24 * 60 * 60 * 1000);
    const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);

    const { renewed, activeListingCount } = await withTransaction(async (session) => {
      const listing = await Listing.findById(listingId).session(session);
      if (!listing) {
        throw AppError.notFound('Listing not found.');
      }
      if (listing.sellerId.toString() !== sellerId) {
        throw AppError.forbidden('You do not own this listing.');
      }

      const canRenew =
        listing.status === 'expired' ||
        (listing.status === 'active' && listing.expiresAt <= threeDaysFromNow);

      if (!canRenew) {
        throw AppError.badRequest(
          'Only expired listings or active listings expiring within 3 days can be renewed.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      let updatedCount: number;
      if (listing.status === 'expired') {
        const incUser = await User.findOneAndUpdate(
          {
            _id: listing.sellerId,
            activeListingCount: { $lt: LIMITS.LISTING_QUOTA },
            status: 'active',
            'sellerProfile.isSellerVerified': true
          },
          { $inc: { activeListingCount: 1 } },
          { session, new: true }
        );
        if (!incUser) {
          throw AppError.unprocessable(
            `Cannot renew listing: maximum of ${LIMITS.LISTING_QUOTA} active listings reached.`,
            ERROR_CODES.QUOTA_EXCEEDED
          );
        }
        updatedCount = incUser.activeListingCount;
      } else {
        const owner = await User.findById(listing.sellerId).session(session);
        updatedCount = owner?.activeListingCount ?? 0;
      }

      listing.status = 'active';
      listing.expiresAt = newExpiresAt;
      listing.expiryWarnedAt = null;
      await listing.save({ session });

      return { renewed: listing, activeListingCount: updatedCount };
    });

    return {
      _id: renewed._id.toString(),
      status: renewed.status,
      expiresAt: renewed.expiresAt.toISOString(),
      activeListingCount
    };
  }
}

export const listingService = new ListingService();
export type { IListing };
