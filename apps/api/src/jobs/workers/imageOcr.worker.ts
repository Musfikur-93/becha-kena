import { containsProhibitedContactOrUrl } from '@becha-kena/shared';

import { getOcrProvider } from '../../adapters/ocr/index.js';
import { getStorage } from '../../adapters/storage/index.js';
import { config } from '../../config/env.js';
import { Listing, ListingImage } from '../../models/index.js';
import { notificationService } from '../../services/notification.service.js';

export interface ImageOcrScanJobData {
  imageId: string;
  r2Key: string;
}

export async function processImageOcrScanJob(
  data: ImageOcrScanJobData
): Promise<{ flagged: boolean; escalatedListingId: string | null }> {
  const imgDoc = await ListingImage.findById(data.imageId);
  if (!imgDoc) {
    return { flagged: false, escalatedListingId: null };
  }

  const buffer = await getStorage().getObject(config.R2_PUBLIC_BUCKET, data.r2Key);
  const scanRes = await getOcrProvider().scan(buffer, data.r2Key);
  const flagged = scanRes.hasQrCode || containsProhibitedContactOrUrl(scanRes.text);

  imgDoc.ocrChecked = true;
  imgDoc.ocrFlagged = flagged;
  await imgDoc.save();

  let escalatedListingId: string | null = null;
  if (imgDoc.listingId) {
    await Listing.updateOne(
      { _id: imgDoc.listingId, 'images.r2Key': data.r2Key },
      { $set: { 'images.$.ocrFlagged': flagged } }
    );

    if (flagged) {
      const escalated = await Listing.findOneAndUpdate(
        { _id: imgDoc.listingId, status: 'active' },
        {
          $set: {
            status: 'under_review',
            moderationEscalatedAt: new Date()
          }
        },
        { new: true }
      );

      if (escalated) {
        escalatedListingId = escalated._id.toString();
        await notificationService.notify(
          escalated.sellerId,
          'LISTING_REVIEW_ESCALATED',
          {
            title: 'Listing Photo Flagged for Review',
            body: 'A phone number, external link, or QR code was detected in your listing photo. An agent is reviewing your listing.',
            data: { listingId: escalatedListingId }
          }
        );
      }
    }
  }

  return { flagged, escalatedListingId };
}
