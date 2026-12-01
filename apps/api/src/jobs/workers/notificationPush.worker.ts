import { notificationService } from '../../services/notification.service.js';

export interface NotificationPushJobData {
  notificationId?: string;
  userId: string;
  type?: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
}

export async function processNotificationPushJob(
  data: NotificationPushJobData
): Promise<{ delivered: boolean; clearedInvalidToken: boolean }> {
  return notificationService.deliverQueuedPush(data);
}
