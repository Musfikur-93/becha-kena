import 'dotenv/config';

import { Queue, Worker, type Job } from 'bullmq';

import { connectMongo, disconnectMongo } from './config/mongo.js';
import { createBullMqConnection, disconnectRedis, getRedis } from './config/redis.js';
import { handleFinalWorkerFailure } from './jobs/dlq.js';
import { QUEUE_NAMES, QUEUE_POLICIES, type QueueName } from './jobs/queues.js';
import {
  processImageOcrScanJob,
  type ImageOcrScanJobData
} from './jobs/workers/imageOcr.worker.js';
import {
  processKycNotificationJob,
  type KycNotificationJobData
} from './jobs/workers/kycNotification.worker.js';
import {
  processListingExpiryCron,
  processListingExpiryWarningCron
} from './jobs/workers/listingExpiry.worker.js';
import { processListingModerationJob } from './jobs/workers/listingModeration.worker.js';
import {
  processEvidencePurgeCron,
  processOrphanImageCleanupCron
} from './jobs/workers/maintenance.worker.js';
import {
  processNotificationPushJob,
  type NotificationPushJobData
} from './jobs/workers/notificationPush.worker.js';
import {
  processOfferExpiryJob,
  type OfferExpiryJobData
} from './jobs/workers/offerExpiry.worker.js';
import { processSnapshotSyncJob } from './jobs/workers/snapshotSync.worker.js';
import { processTrustScoreRecalcJob } from './jobs/workers/trustScore.worker.js';
import { processViewsFlushCron } from './jobs/workers/viewsFlush.worker.js';
import { logger } from './utils/logger.js';

function spawnManagedWorker<T = Record<string, unknown>>(
  queueName: Exclude<QueueName, 'dead_letter'>,
  handler: (job: Job<T>) => Promise<unknown>
): Worker<T> {
  const policy = QUEUE_POLICIES[queueName];
  const worker = new Worker<T>(queueName, handler, {
    connection: createBullMqConnection(),
    concurrency: policy.concurrency
  });

  worker.on('failed', (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? policy.attempts;
    if (job.attemptsMade >= maxAttempts) {
      handleFinalWorkerFailure({
        queue: queueName,
        jobId: String(job.id ?? 'unknown'),
        jobName: job.name,
        failedReason: err.message,
        attemptsMade: job.attemptsMade,
        data: (job.data as Record<string, unknown>) ?? {}
      }).catch((dlqErr) => {
        logger.error({ err: dlqErr, queueName }, 'Failed recording job in dead_letter queue');
      });
    }
  });

  return worker;
}

async function registerCronSchedules(): Promise<Queue[]> {
  const conn = createBullMqConnection();
  const cronDefs: Array<{ queue: QueueName; jobName: string; pattern: string }> = [
    { queue: QUEUE_NAMES.VIEWS_FLUSH_CRON, jobName: 'flush_views', pattern: '*/5 * * * *' },
    { queue: QUEUE_NAMES.LISTING_EXPIRY_CRON, jobName: 'expire_listings', pattern: '0 * * * *' },
    {
      queue: QUEUE_NAMES.LISTING_EXPIRY_WARNING_CRON,
      jobName: 'warn_expiring_listings',
      pattern: '15 * * * *'
    },
    {
      queue: QUEUE_NAMES.ORPHAN_IMAGE_CLEANUP_CRON,
      jobName: 'cleanup_orphan_images',
      pattern: '30 * * * *'
    },
    { queue: QUEUE_NAMES.EVIDENCE_PURGE_CRON, jobName: 'purge_expired_evidence', pattern: '0 3 * * *' }
  ];

  const schedulerQueues: Queue[] = [];
  for (const def of cronDefs) {
    const q = new Queue(def.queue, { connection: conn });
    await q.upsertJobScheduler(def.jobName, { pattern: def.pattern }, { name: def.jobName, data: {} });
    schedulerQueues.push(q);
  }
  return schedulerQueues;
}

async function bootstrapWorkers(): Promise<void> {
  await connectMongo();
  await getRedis().connect();

  const workers: Worker[] = [
    spawnManagedWorker<KycNotificationJobData>(QUEUE_NAMES.KYC_NOTIFICATION, async (job) => {
      await processKycNotificationJob(job.data);
    }),
    spawnManagedWorker<{ sellerId: string }>(QUEUE_NAMES.SNAPSHOT_SYNC, async (job) => {
      await processSnapshotSyncJob(job.data.sellerId);
    }),
    spawnManagedWorker<NotificationPushJobData>(QUEUE_NAMES.NOTIFICATION_PUSH, async (job) => {
      await processNotificationPushJob(job.data);
    }),
    spawnManagedWorker<{ sellerId: string }>(QUEUE_NAMES.TRUST_SCORE_RECALC, async (job) => {
      await processTrustScoreRecalcJob(job.data.sellerId);
    }),
    spawnManagedWorker<ImageOcrScanJobData>(QUEUE_NAMES.IMAGE_OCR_SCAN, async (job) => {
      await processImageOcrScanJob(job.data);
    }),
    spawnManagedWorker<{ listingId: string }>(QUEUE_NAMES.LISTING_MODERATION, async (job) => {
      await processListingModerationJob(job.data.listingId);
    }),
    spawnManagedWorker<OfferExpiryJobData>(QUEUE_NAMES.OFFER_EXPIRY, async (job) => {
      await processOfferExpiryJob(job.data);
    }),
    spawnManagedWorker(QUEUE_NAMES.VIEWS_FLUSH_CRON, async () => {
      await processViewsFlushCron();
    }),
    spawnManagedWorker(QUEUE_NAMES.LISTING_EXPIRY_CRON, async () => {
      await processListingExpiryCron();
    }),
    spawnManagedWorker(QUEUE_NAMES.LISTING_EXPIRY_WARNING_CRON, async () => {
      await processListingExpiryWarningCron();
    }),
    spawnManagedWorker(QUEUE_NAMES.EVIDENCE_PURGE_CRON, async () => {
      await processEvidencePurgeCron();
    }),
    spawnManagedWorker(QUEUE_NAMES.ORPHAN_IMAGE_CLEANUP_CRON, async () => {
      await processOrphanImageCleanupCron();
    })
  ];

  const schedulerQueues = await registerCronSchedules();
  logger.info({ workerCount: workers.length }, 'Becha-Kena BullMQ workers & cron schedulers active');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down BullMQ workers gracefully');

    await Promise.all(workers.map((w) => w.close()));
    await Promise.all(schedulerQueues.map((q) => q.close()));
    await Promise.all([disconnectMongo(), disconnectRedis()]);
    process.exit(0);
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

bootstrapWorkers().catch((err) => {
  logger.fatal({ err }, 'Fatal error starting BullMQ worker process');
  process.exit(1);
});
