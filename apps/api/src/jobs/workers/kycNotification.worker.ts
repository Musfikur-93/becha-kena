import type { NotificationType } from '@becha-kena/shared';

import { notificationService } from '../../services/notification.service.js';

export interface KycNotificationJobData {
  userId: string;
  type: Extract<NotificationType, 'KYC_APPROVED' | 'KYC_MANUAL_REVIEW' | 'KYC_REJECTED'>;
  verificationId?: string;
  rejectionReason?: string | null;
}

export async function processKycNotificationJob(data: KycNotificationJobData): Promise<void> {
  if (data.type === 'KYC_APPROVED') {
    await notificationService.notify(
      data.userId,
      'KYC_APPROVED',
      {
        title: 'Seller Identity Verified!',
        body: 'Verified! You can now post up to 5 free listings.',
        data: { verificationId: data.verificationId ?? null }
      },
      ['in_app', 'push', 'sms']
    );
    return;
  }

  if (data.type === 'KYC_MANUAL_REVIEW') {
    await notificationService.notify(
      data.userId,
      'KYC_MANUAL_REVIEW',
      {
        title: 'e-KYC Routed for Priority Review',
        body: 'Your identity documents are in our compliance review queue (usually within 4 hours).',
        data: { verificationId: data.verificationId ?? null }
      },
      ['in_app', 'push']
    );
    return;
  }

  await notificationService.notify(
    data.userId,
    'KYC_REJECTED',
    {
      title: 'e-KYC Verification Needs Retry',
      body: `Verification could not be completed (${data.rejectionReason ?? 'check glare/lighting'}). Please resubmit clear photos.`,
      data: {
        verificationId: data.verificationId ?? null,
        rejectionReason: data.rejectionReason ?? null
      }
    },
    ['in_app', 'push']
  );
}
