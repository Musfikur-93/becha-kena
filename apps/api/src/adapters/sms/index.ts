import { config } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';

export interface SmsProvider {
  send(phone: string, message: string): Promise<void>;
}

export class HttpSmsAdapter implements SmsProvider {
  constructor(
    private readonly name: string,
    private readonly url: string,
    private readonly apiKey: string,
    private readonly senderId: string
  ) {}

  async send(phone: string, message: string): Promise<void> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        senderId: this.senderId,
        to: phone,
        message
      }),
      signal: AbortSignal.timeout(3000)
    });

    if (!res.ok) {
      throw new Error(`${this.name} SMS gateway returned HTTP ${res.status}`);
    }
  }
}

export interface MockSentSms {
  phone: string;
  message: string;
  sentAt: Date;
}

export class MockSmsAdapter implements SmsProvider {
  public readonly sent: MockSentSms[] = [];

  async send(phone: string, message: string): Promise<void> {
    this.sent.push({ phone, message, sentAt: new Date() });
    // Never pass raw OTP or full phone to structured logger (asserted in B05 tests)
    if (config.NODE_ENV === 'development') {
      process.stdout.write(`[MOCK SMS -> ${phone}] ${message}\n`);
    }
  }

  getLastOtp(phone: string): string | null {
    for (let i = this.sent.length - 1; i >= 0; i -= 1) {
      const item = this.sent[i];
      if (item && item.phone === phone) {
        const match = item.message.match(/\b(\d{6})\b/);
        if (match?.[1]) return match[1];
      }
    }
    return null;
  }

  clear(): void {
    this.sent.length = 0;
  }
}

export class FailoverSmsService {
  constructor(
    private readonly primary: SmsProvider,
    private readonly secondary: SmsProvider
  ) {}

  async send(phone: string, message: string): Promise<'primary' | 'secondary'> {
    try {
      await this.primary.send(phone, message);
      return 'primary';
    } catch (primaryErr) {
      logger.warn({ err: primaryErr }, 'Primary SMS gateway failed; attempting secondary failover');
      try {
        await this.secondary.send(phone, message);
        return 'secondary';
      } catch (secondaryErr) {
        logger.error({ err: secondaryErr }, 'Both primary and secondary SMS gateways failed');
        throw AppError.fromCode(
          'EXTERNAL_PROVIDER_DEGRADED',
          'SMS delivery service is temporarily unavailable. Please try again in a minute.',
          undefined,
          60
        );
      }
    }
  }
}

let mockSmsSingleton: MockSmsAdapter | null = null;
let activeSmsService: FailoverSmsService | null = null;

export function getMockSmsAdapter(): MockSmsAdapter {
  if (!mockSmsSingleton) {
    mockSmsSingleton = new MockSmsAdapter();
  }
  return mockSmsSingleton;
}

export function getSmsService(): FailoverSmsService {
  if (!activeSmsService) {
    if (config.SMS_MODE === 'live') {
      const primary = new HttpSmsAdapter(
        'primary',
        config.SMS_PRIMARY_URL,
        config.SMS_PRIMARY_API_KEY,
        config.SMS_PRIMARY_SENDER_ID
      );
      const secondary = new HttpSmsAdapter(
        'secondary',
        config.SMS_SECONDARY_URL,
        config.SMS_SECONDARY_API_KEY,
        config.SMS_SECONDARY_SENDER_ID
      );
      activeSmsService = new FailoverSmsService(primary, secondary);
    } else {
      const mock = getMockSmsAdapter();
      activeSmsService = new FailoverSmsService(mock, mock);
    }
  }
  return activeSmsService;
}

export function setSmsService(service: FailoverSmsService | null): void {
  activeSmsService = service;
}
