import { Category, Listing, ListingImage, type IListingImageEmbedded } from '../../models/index.js';
import { categoryService } from '../../services/category.service.js';
import {
  assertCategoryPriceFloor,
  assertListingContentSafe,
  validateCategoryAttributes
} from '../../services/listing.service.js';
import { notificationService } from '../../services/notification.service.js';

export interface ListingModerationResult {
  listingId: string;
  outcome: 'approved' | 'escalated' | 'skipped';
  reason?: string;
}

/**
 * Re-runs automated safety & compliance checks on a listing's `pendingRevision`
 * after a major edit (FR-LST-03: <5 min fast track vs <2h human escalation).
 */
export async function processListingModerationJob(
  listingId: string
): Promise<ListingModerationResult> {
  const listing = await Listing.findById(listingId);
  if (!listing || listing.status !== 'under_review' || !listing.pendingRevision) {
    return { listingId, outcome: 'skipped' };
  }

  const rev = listing.pendingRevision;
  const candidateTitle = typeof rev['title'] === 'string' ? rev['title'] : listing.title;
  const candidateDesc =
    typeof rev['description'] === 'string' ? rev['description'] : listing.description;
  const candidateCatId =
    typeof rev['categoryId'] === 'string' ? rev['categoryId'] : listing.categoryId.toString();
  const candidateCondition =
    typeof rev['condition'] === 'string' ? rev['condition'] : listing.condition;
  const candidatePrice = typeof rev['price'] === 'number' ? rev['price'] : listing.price;
  const candidateImages = (
    Array.isArray(rev['images']) ? rev['images'] : listing.images
  ) as IListingImageEmbedded[];

  try {
    assertListingContentSafe(candidateTitle, candidateDesc);

    const cat = await categoryService.getLeafForListing(candidateCatId);
    assertCategoryPriceFloor(candidateCondition, candidatePrice, cat);

    if (rev['attributes'] && typeof rev['attributes'] === 'object') {
      const catDoc = await Category.findById(cat._id).lean();
      if (catDoc) {
        validateCategoryAttributes(
          catDoc.attributeSchema,
          rev['attributes'] as Record<string, unknown>
        );
      }
    }

    // Verify every image in the candidate set is OCR checked and not flagged
    const r2Keys = candidateImages.map((img) => img.r2Key);
    const dbImages = await ListingImage.find({ r2Key: { $in: r2Keys } }).lean();
    if (dbImages.length !== r2Keys.length) {
      throw new Error('Missing ListingImage metadata records for OCR check.');
    }

    const allClear = dbImages.every((img) => img.ocrChecked && !img.ocrFlagged);
    if (!allClear) {
      throw new Error('One or more images failed or are awaiting OCR safety clearance.');
    }

    // Passed automated fast-track -> apply pendingRevision to listing and re-activate
    if (rev['categoryId']) listing.categoryId = cat._id;
    if (typeof rev['title'] === 'string') listing.title = rev['title'];
    if (typeof rev['description'] === 'string') listing.description = rev['description'];
    if (typeof rev['condition'] === 'string') {
      listing.condition = rev['condition'] as typeof listing.condition;
    }
    if (typeof rev['price'] === 'number') listing.price = rev['price'];
    if (typeof rev['isNegotiable'] === 'boolean') listing.isNegotiable = rev['isNegotiable'];
    if (typeof rev['contactPhone'] === 'string') listing.contactPhone = rev['contactPhone'];
    if (rev['attributes'] && typeof rev['attributes'] === 'object') {
      listing.attributes = new Map(Object.entries(rev['attributes'] as Record<string, unknown>));
    }
    if (Array.isArray(rev['images'])) {
      listing.images = candidateImages;
      listing.coverImageUrl =
        typeof rev['coverImageUrl'] === 'string'
          ? rev['coverImageUrl']
          : (candidateImages[0]?.cdnUrl ?? listing.coverImageUrl);
      await Promise.all(
        candidateImages.map((img, idx) =>
          ListingImage.updateOne(
            { r2Key: img.r2Key },
            { $set: { listingId: listing._id, sortOrder: idx } }
          )
        )
      );
    }

    listing.status = 'active';
    listing.pendingRevision = null;
    listing.moderationEscalatedAt = null;
    await listing.save();

    await notificationService.notify(listing.sellerId, 'LISTING_APPROVED', {
      title: 'Listing Update Approved',
      body: 'Your listing update passed safety checks and is now live.',
      data: { listingId }
    });

    return { listingId, outcome: 'approved' };
  } catch (err) {
    // Escalate to human moderation queue (< 2h SLA)
    listing.moderationEscalatedAt = new Date();
    await listing.save();

    await notificationService.notify(listing.sellerId, 'LISTING_REVIEW_ESCALATED', {
      title: 'Listing Escalated for Human Review',
      body: 'An agent is reviewing your listing — you will hear back within 2 hours.',
      data: { listingId }
    });

    return {
      listingId,
      outcome: 'escalated',
      reason: err instanceof Error ? err.message : 'Automated moderation check failed.'
    };
  }
}
