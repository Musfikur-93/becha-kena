import { Types } from 'mongoose';

import { Listing, ListingImage } from '../models/index.js';
import { auditService } from '../services/audit.service.js';
import { logger } from '../utils/logger.js';

import { QUEUE_NAMES, getQueueProducer, type QueueName } from './queues.js';

const SYSTEM_OBJECT_ID = new Types.ObjectId('000000000000000000000000');

export interface FinalJobFailureInput {
  queue: QueueName;
  jobId: string;
  jobName: string;
  failedReason: string;
  attemptsMade: number;
  data: Record<string, unknown>;
}

/**
 * Dead-Letter Queue (DLQ) escalation handler per architecture.md §5.6 & prompt.md B20:
 * - Always records failed job metadata into `dead_letter`.
 * - `kyc_notification_queue`: writes immutable SYSTEM entry to `admin_audit_logs` + error alert.
 * - `snapshot_sync_queue`: re-enqueues once with a 5s delay; alerts Admin if second pass fails.
 * - `image_ocr_scan_queue`: flags associated listing for manual image review.
 */
export async function handleFinalWorkerFailure(input: FinalJobFailureInput): Promise<void> {
  const producer = getQueueProducer();

  await producer.pushDeadLetter({
    queue: input.queue,
    jobId: input.jobId,
    jobName: input.jobName,
    failedReason: input.failedReason,
    attemptsMade: input.attemptsMade,
    data: input.data,
    failedAt: new Date().toISOString()
  });

  if (input.queue === QUEUE_NAMES.KYC_NOTIFICATION) {
    const rawUserId = typeof input.data['userId'] === 'string' ? input.data['userId'] : undefined;
    const targetId =
      rawUserId && Types.ObjectId.isValid(rawUserId)
        ? new Types.ObjectId(rawUserId)
        : SYSTEM_OBJECT_ID;

    await auditService.log({
      adminId: SYSTEM_OBJECT_ID,
      action: 'DLQ_KYC_NOTIFICATION_FAILURE',
      targetType: 'SYSTEM',
      targetId,
      details: {
        jobId: input.jobId,
        failedReason: input.failedReason,
        attemptsMade: input.attemptsMade
      },
      ipAddress: 'system-worker'
    });

    logger.error(
      {
        alert: 'KYC_NOTIFICATION_DLQ_FAILURE',
        jobId: input.jobId,
        failedReason: input.failedReason
      },
      'Critical KYC notification job exhausted all retries and entered DLQ'
    );
    return;
  }

  if (input.queue === QUEUE_NAMES.SNAPSHOT_SYNC) {
    if (!input.data['_dlqRequeuedOnce']) {
      await producer.enqueue(
        QUEUE_NAMES.SNAPSHOT_SYNC,
        input.jobName,
        { ...input.data, _dlqRequeuedOnce: true },
        { delay: 5000 }
      );
      logger.warn(
        { jobId: input.jobId, sellerId: input.data['sellerId'] },
        'Re-enqueued failed snapshot_sync job once after retry exhaustion'
      );
    } else {
      logger.error(
        {
          alert: 'SNAPSHOT_SYNC_DLQ_CRITICAL',
          jobId: input.jobId,
          sellerId: input.data['sellerId'],
          failedReason: input.failedReason
        },
        'snapshot_sync_queue failed even after DLQ re-enqueue; manual admin inspection required'
      );
    }
    return;
  }

  if (input.queue === QUEUE_NAMES.IMAGE_OCR_SCAN) {
    const imageId = typeof input.data['imageId'] === 'string' ? input.data['imageId'] : undefined;
    if (imageId && Types.ObjectId.isValid(imageId)) {
      const img = await ListingImage.findByIdAndUpdate(
        imageId,
        { $set: { ocrChecked: true, ocrFlagged: true } },
        { new: true }
      ).lean();

      if (img?.listingId) {
        await Listing.findOneAndUpdate(
          { _id: img.listingId, status: 'active' },
          { $set: { status: 'under_review', moderationEscalatedAt: new Date() } }
        );
      }
    }
  }
}
