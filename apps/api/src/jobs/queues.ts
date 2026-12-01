import { Queue, type BackoffOptions, type JobsOptions } from 'bullmq';

import { config } from '../config/env.js';
import { createBullMqConnection } from '../config/redis.js';

export const QUEUE_NAMES = {
  KYC_NOTIFICATION: 'kyc_notification_queue',
  SNAPSHOT_SYNC: 'snapshot_sync_queue',
  NOTIFICATION_PUSH: 'notification_push_queue',
  TRUST_SCORE_RECALC: 'trust_score_recalc_queue',
  IMAGE_OCR_SCAN: 'image_ocr_scan_queue',
  LISTING_MODERATION: 'listing_moderation_queue',
  OFFER_EXPIRY: 'offer_expiry_queue',
  VIEWS_FLUSH_CRON: 'views_flush_cron',
  LISTING_EXPIRY_CRON: 'listing_expiry_cron',
  LISTING_EXPIRY_WARNING_CRON: 'listing_expiry_warning_cron',
  EVIDENCE_PURGE_CRON: 'evidence_purge_cron',
  ORPHAN_IMAGE_CLEANUP_CRON: 'orphan_image_cleanup_cron',
  DEAD_LETTER: 'dead_letter'
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export interface QueuePolicy {
  priority: number;
  attempts: number;
  backoff?: BackoffOptions;
  concurrency: number;
}

/**
 * Priority, retry, backoff, and concurrency matrix per architecture.md §5.6 & prompt.md B20.
 */
export const QUEUE_POLICIES: Record<Exclude<QueueName, 'dead_letter'>, QueuePolicy> = {
  kyc_notification_queue: {
    priority: 1,
    attempts: 5,
    backoff: { type: 'exponential', delay: 2000 },
    concurrency: 1
  },
  snapshot_sync_queue: {
    priority: 2,
    attempts: 3,
    backoff: { type: 'fixed', delay: 5000 },
    concurrency: 1
  },
  notification_push_queue: {
    priority: 2,
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    concurrency: 5
  },
  trust_score_recalc_queue: {
    priority: 3,
    attempts: 3,
    backoff: { type: 'fixed', delay: 10000 },
    concurrency: 5
  },
  image_ocr_scan_queue: {
    priority: 3,
    attempts: 2,
    backoff: { type: 'fixed', delay: 30000 },
    concurrency: 5
  },
  listing_moderation_queue: {
    priority: 2,
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    concurrency: 5
  },
  offer_expiry_queue: {
    priority: 3,
    attempts: 3,
    backoff: { type: 'fixed', delay: 10000 },
    concurrency: 5
  },
  views_flush_cron: {
    priority: 5,
    attempts: 1,
    concurrency: 1
  },
  listing_expiry_cron: {
    priority: 5,
    attempts: 2,
    backoff: { type: 'fixed', delay: 60000 },
    concurrency: 1
  },
  listing_expiry_warning_cron: {
    priority: 5,
    attempts: 2,
    backoff: { type: 'fixed', delay: 60000 },
    concurrency: 1
  },
  evidence_purge_cron: {
    priority: 5,
    attempts: 2,
    backoff: { type: 'fixed', delay: 60000 },
    concurrency: 1
  },
  orphan_image_cleanup_cron: {
    priority: 5,
    attempts: 2,
    backoff: { type: 'fixed', delay: 60000 },
    concurrency: 1
  }
};

export interface DeadLetterEntry {
  queue: string;
  jobId: string;
  jobName: string;
  failedReason: string;
  attemptsMade: number;
  data: Record<string, unknown>;
  failedAt: string;
}

export interface QueueHealthRow {
  name: QueueName;
  waiting: number;
  active: number;
  failed: number;
  delayed: number;
  deadLetterCount: number;
}

export interface QueueHealthReport {
  queues: QueueHealthRow[];
  deadLetterTotal: number;
  oldestDeadLetterAgeSeconds: number | null;
}

export interface EnqueuedJobRecord {
  queueName: QueueName;
  jobName: string;
  data: Record<string, unknown>;
  opts?: JobsOptions;
  enqueuedAt: number;
}

export interface QueueProducer {
  enqueue(
    queueName: QueueName,
    jobName: string,
    data: Record<string, unknown>,
    opts?: JobsOptions
  ): Promise<void>;
  pushDeadLetter(entry: DeadLetterEntry): Promise<void>;
  getQueueHealth(): Promise<QueueHealthReport>;
  closeAll(): Promise<void>;
}

const MONITORED_QUEUES: Exclude<QueueName, 'dead_letter'>[] = [
  QUEUE_NAMES.KYC_NOTIFICATION,
  QUEUE_NAMES.SNAPSHOT_SYNC,
  QUEUE_NAMES.NOTIFICATION_PUSH,
  QUEUE_NAMES.TRUST_SCORE_RECALC,
  QUEUE_NAMES.IMAGE_OCR_SCAN,
  QUEUE_NAMES.LISTING_MODERATION,
  QUEUE_NAMES.OFFER_EXPIRY,
  QUEUE_NAMES.VIEWS_FLUSH_CRON,
  QUEUE_NAMES.LISTING_EXPIRY_CRON,
  QUEUE_NAMES.LISTING_EXPIRY_WARNING_CRON,
  QUEUE_NAMES.EVIDENCE_PURGE_CRON,
  QUEUE_NAMES.ORPHAN_IMAGE_CLEANUP_CRON
];

export class BullMqQueueProducer implements QueueProducer {
  private readonly queues = new Map<QueueName, Queue>();
  private readonly connection = createBullMqConnection();

  private getQueue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.connection });
      this.queues.set(name, q);
    }
    return q;
  }

  async enqueue(
    queueName: QueueName,
    jobName: string,
    data: Record<string, unknown>,
    opts?: JobsOptions
  ): Promise<void> {
    const policy =
      queueName !== QUEUE_NAMES.DEAD_LETTER ? QUEUE_POLICIES[queueName] : undefined;
    const mergedOpts: JobsOptions = {
      ...(policy
        ? {
            priority: policy.priority,
            attempts: policy.attempts,
            ...(policy.backoff ? { backoff: policy.backoff } : {})
          }
        : {}),
      ...opts
    };
    await this.getQueue(queueName).add(jobName, data, mergedOpts);
  }

  async pushDeadLetter(entry: DeadLetterEntry): Promise<void> {
    await this.getQueue(QUEUE_NAMES.DEAD_LETTER).add('dead_letter_item', entry, {
      removeOnComplete: false,
      removeOnFail: false
    });
  }

  async getQueueHealth(): Promise<QueueHealthReport> {
    const dlq = this.getQueue(QUEUE_NAMES.DEAD_LETTER);
    const dlqCounts = await dlq.getJobCounts('waiting', 'delayed', 'failed');
    const dlqJobs = await dlq.getJobs(['waiting', 'delayed', 'failed'], 0, 200);

    let oldestDeadLetterAgeSeconds: number | null = null;
    const perQueueDlq = new Map<string, number>();

    for (const j of dlqJobs) {
      const payload = j.data as Partial<DeadLetterEntry> | undefined;
      if (payload?.queue) {
        perQueueDlq.set(payload.queue, (perQueueDlq.get(payload.queue) ?? 0) + 1);
      }
      const ts = j.timestamp || Date.now();
      const ageSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
      if (oldestDeadLetterAgeSeconds === null || ageSec > oldestDeadLetterAgeSeconds) {
        oldestDeadLetterAgeSeconds = ageSec;
      }
    }

    const queues: QueueHealthRow[] = await Promise.all(
      MONITORED_QUEUES.map(async (qName) => {
        const counts = await this.getQueue(qName).getJobCounts(
          'waiting',
          'active',
          'failed',
          'delayed'
        );
        return {
          name: qName,
          waiting: counts['waiting'] ?? 0,
          active: counts['active'] ?? 0,
          failed: counts['failed'] ?? 0,
          delayed: counts['delayed'] ?? 0,
          deadLetterCount: perQueueDlq.get(qName) ?? 0
        };
      })
    );

    const deadLetterTotal =
      (dlqCounts['waiting'] ?? 0) + (dlqCounts['delayed'] ?? 0) + (dlqCounts['failed'] ?? 0);

    return {
      queues,
      deadLetterTotal,
      oldestDeadLetterAgeSeconds
    };
  }

  async closeAll(): Promise<void> {
    await Promise.all(Array.from(this.queues.values()).map((q) => q.close()));
    this.queues.clear();
    await this.connection.quit();
  }
}

export class InMemoryQueueProducer implements QueueProducer {
  public readonly jobs: EnqueuedJobRecord[] = [];
  public readonly deadLetters: DeadLetterEntry[] = [];

  async enqueue(
    queueName: QueueName,
    jobName: string,
    data: Record<string, unknown>,
    opts?: JobsOptions
  ): Promise<void> {
    const policy =
      queueName !== QUEUE_NAMES.DEAD_LETTER ? QUEUE_POLICIES[queueName] : undefined;
    const mergedOpts: JobsOptions = {
      ...(policy
        ? {
            priority: policy.priority,
            attempts: policy.attempts,
            ...(policy.backoff ? { backoff: policy.backoff } : {})
          }
        : {}),
      ...opts
    };
    this.jobs.push({
      queueName,
      jobName,
      data,
      opts: mergedOpts,
      enqueuedAt: Date.now()
    });
  }

  async pushDeadLetter(entry: DeadLetterEntry): Promise<void> {
    this.deadLetters.push(entry);
  }

  async getQueueHealth(): Promise<QueueHealthReport> {
    let oldestDeadLetterAgeSeconds: number | null = null;
    for (const dl of this.deadLetters) {
      const ts = new Date(dl.failedAt).getTime();
      if (!Number.isNaN(ts)) {
        const age = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (oldestDeadLetterAgeSeconds === null || age > oldestDeadLetterAgeSeconds) {
          oldestDeadLetterAgeSeconds = age;
        }
      }
    }

    const queues: QueueHealthRow[] = MONITORED_QUEUES.map((qName) => {
      const matching = this.jobs.filter((j) => j.queueName === qName);
      const delayed = matching.filter((j) => (j.opts?.delay ?? 0) > 0).length;
      const waiting = matching.length - delayed;
      const dlqCount = this.deadLetters.filter((d) => d.queue === qName).length;
      return {
        name: qName,
        waiting,
        active: 0,
        failed: 0,
        delayed,
        deadLetterCount: dlqCount
      };
    });

    return {
      queues,
      deadLetterTotal: this.deadLetters.length,
      oldestDeadLetterAgeSeconds
    };
  }

  async closeAll(): Promise<void> {
    this.jobs.length = 0;
    this.deadLetters.length = 0;
  }

  clear(): void {
    this.jobs.length = 0;
    this.deadLetters.length = 0;
  }
}

let activeProducer: QueueProducer | null = null;

export function getQueueProducer(): QueueProducer {
  if (!activeProducer) {
    activeProducer =
      config.NODE_ENV === 'test' ? new InMemoryQueueProducer() : new BullMqQueueProducer();
  }
  return activeProducer;
}

export function setQueueProducer(producer: QueueProducer | null): void {
  activeProducer = producer;
}
