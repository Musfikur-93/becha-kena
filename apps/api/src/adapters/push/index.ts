import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';

import { config } from '../../config/env.js';
import { logger } from '../../utils/logger.js';

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface PushSendResult {
  ok: boolean;
  invalidToken?: boolean;
}

export interface PushProvider {
  send(token: string, payload: PushPayload): Promise<PushSendResult>;
}

export class FcmAdapter implements PushProvider {
  private ensureInitialized(): void {
    if (getApps().length === 0) {
      initializeApp({
        credential: cert({
          projectId: config.FCM_PROJECT_ID,
          clientEmail: config.FCM_CLIENT_EMAIL,
          privateKey: config.FCM_PRIVATE_KEY.replace(/\\n/g, '\n')
        })
      });
    }
  }

  async send(token: string, payload: PushPayload): Promise<PushSendResult> {
    this.ensureInitialized();
    try {
      await getMessaging().send({
        token,
        notification: {
          title: payload.title,
          body: payload.body
        },
        data: payload.data ?? {}
      });
      return { ok: true };
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token' ||
        code === 'messaging/invalid-argument'
      ) {
        return { ok: false, invalidToken: true };
      }
      logger.warn({ err, code }, 'FCM push delivery failed');
      throw err;
    }
  }
}

export interface MockSentPush {
  token: string;
  payload: PushPayload;
  sentAt: Date;
}

export class MockPushAdapter implements PushProvider {
  public readonly sent: MockSentPush[] = [];

  async send(token: string, payload: PushPayload): Promise<PushSendResult> {
    if (token.startsWith('invalid_') || token.startsWith('expired_')) {
      return { ok: false, invalidToken: true };
    }
    this.sent.push({ token, payload, sentAt: new Date() });
    return { ok: true };
  }

  clear(): void {
    this.sent.length = 0;
  }
}

let mockPushSingleton: MockPushAdapter | null = null;
let activePushProvider: PushProvider | null = null;

export function getMockPushAdapter(): MockPushAdapter {
  if (!mockPushSingleton) {
    mockPushSingleton = new MockPushAdapter();
  }
  return mockPushSingleton;
}

export function getPushProvider(): PushProvider {
  if (!activePushProvider) {
    activePushProvider =
      config.FCM_MODE === 'live' ? new FcmAdapter() : getMockPushAdapter();
  }
  return activePushProvider;
}

export function setPushProvider(provider: PushProvider | null): void {
  activePushProvider = provider;
}
