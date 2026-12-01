import CircuitBreaker from 'opossum';

import { config } from '../../config/env.js';

export interface VerifyNidInput {
  nidNumber: string;
  dob: string;
  fullName: string;
}

export interface VerifyNidResult {
  matched: boolean;
  canonicalSmartNid: string;
  nameOnRecord: string;
  dobOnRecord: string;
  isDeceased: boolean;
  refId: string;
  nidPhotoRef: string;
  raw: unknown;
}

export interface MatchFaceInput {
  selfie: Buffer;
  nidPhotoRef: string;
}

export interface KycProvider {
  verifyNid(input: VerifyNidInput): Promise<VerifyNidResult>;
  matchFace(input: MatchFaceInput): Promise<{ score: number }>;
}

export class PorichoyAdapter implements KycProvider {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string
  ) {}

  async verifyNid(input: VerifyNidInput): Promise<VerifyNidResult> {
    const res = await fetch(`${this.baseUrl}/api/v2/verifications/autofill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey
      },
      body: JSON.stringify({
        nidNumber: input.nidNumber,
        dateOfBirth: input.dob,
        fullName: input.fullName
      }),
      signal: AbortSignal.timeout(8000)
    });

    if (!res.ok) {
      throw new Error(`Porichoy API returned HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      status?: string;
      transactionId?: string;
      data?: {
        nid?: {
          nationalIdNumber?: string;
          fullNameEN?: string;
          dateOfBirth?: string;
          photo?: string;
          status?: string;
        };
      };
    };

    const nidData = json.data?.nid;
    const matched = Boolean(nidData?.nationalIdNumber);
    const canonical = (nidData?.nationalIdNumber ?? input.nidNumber).slice(-10);

    return {
      matched,
      canonicalSmartNid: canonical,
      nameOnRecord: nidData?.fullNameEN ?? input.fullName,
      dobOnRecord: nidData?.dateOfBirth ?? input.dob,
      isDeceased: nidData?.status === 'DECEASED',
      refId: json.transactionId ?? `porichoy_${Date.now()}`,
      nidPhotoRef: nidData?.photo ?? 'porichoy-photo-ref',
      raw: json
    };
  }

  async matchFace(input: MatchFaceInput): Promise<{ score: number }> {
    const res = await fetch(`${this.baseUrl}/api/v2/verifications/face-match`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey
      },
      body: JSON.stringify({
        selfieBase64: input.selfie.toString('base64'),
        nidPhotoRef: input.nidPhotoRef
      }),
      signal: AbortSignal.timeout(8000)
    });

    if (!res.ok) {
      throw new Error(`Porichoy Face API returned HTTP ${res.status}`);
    }

    const json = (await res.json()) as { score?: number };
    return { score: json.score ?? 0 };
  }
}

export class MockKycProvider implements KycProvider {
  public readonly faceScores = new Map<string, number>();
  public readonly nidCanonicalMap = new Map<string, string>();
  public defaultFaceScore = 91.5;

  async verifyNid(input: VerifyNidInput): Promise<VerifyNidResult> {
    if (input.nidNumber.endsWith('777')) {
      const err = new Error('Porichoy upstream timeout (simulated ETIMEDOUT)');
      (err as { code?: string }).code = 'ETIMEDOUT';
      throw err;
    }

    const canonical =
      this.nidCanonicalMap.get(input.nidNumber) ?? input.nidNumber.slice(-10).padStart(10, '0');

    if (input.nidNumber.endsWith('000')) {
      return {
        matched: false,
        canonicalSmartNid: canonical,
        nameOnRecord: input.fullName,
        dobOnRecord: input.dob,
        isDeceased: false,
        refId: `mock_porichoy_${Date.now()}`,
        nidPhotoRef: `mock-nid-${input.nidNumber}`,
        raw: { matched: false, reason: 'NID_DOB_MISMATCH' }
      };
    }

    if (input.nidNumber.endsWith('999')) {
      return {
        matched: true,
        canonicalSmartNid: canonical,
        nameOnRecord: input.fullName,
        dobOnRecord: input.dob,
        isDeceased: true,
        refId: `mock_porichoy_${Date.now()}`,
        nidPhotoRef: `mock-nid-${input.nidNumber}`,
        raw: { matched: true, status: 'DECEASED' }
      };
    }

    return {
      matched: true,
      canonicalSmartNid: canonical,
      nameOnRecord: input.fullName,
      dobOnRecord: input.dob,
      isDeceased: false,
      refId: `mock_porichoy_${Date.now()}`,
      nidPhotoRef: `mock-nid-${input.nidNumber}`,
      raw: { matched: true, canonicalSmartNid: canonical }
    };
  }

  async matchFace(input: MatchFaceInput): Promise<{ score: number }> {
    const score = this.faceScores.get(input.nidPhotoRef) ?? this.defaultFaceScore;
    return { score };
  }

  reset(): void {
    this.faceScores.clear();
    this.nidCanonicalMap.clear();
    this.defaultFaceScore = 91.5;
  }
}

async function verifyNidWithRetry(
  provider: KycProvider,
  input: VerifyNidInput,
  maxRetries = 2
): Promise<VerifyNidResult> {
  let attempt = 0;
  while (true) {
    try {
      return await provider.verifyNid(input);
    } catch (err) {
      if (attempt >= maxRetries) {
        throw err;
      }
      attempt += 1;
      const delayMs = config.NODE_ENV === 'test' ? 10 * attempt : 300 * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

let mockKycSingleton: MockKycProvider | null = null;
let activeProvider: KycProvider | null = null;
let activeBreaker: CircuitBreaker<[VerifyNidInput], VerifyNidResult> | null = null;

export function getMockKycProvider(): MockKycProvider {
  if (!mockKycSingleton) {
    mockKycSingleton = new MockKycProvider();
  }
  return mockKycSingleton;
}

export function getKycProvider(): KycProvider {
  if (!activeProvider) {
    activeProvider =
      config.PORICHOY_MODE === 'live'
        ? new PorichoyAdapter(config.PORICHOY_BASE_URL, config.PORICHOY_API_KEY)
        : getMockKycProvider();
  }
  return activeProvider;
}

export function getPorichoyVerifyBreaker(): CircuitBreaker<[VerifyNidInput], VerifyNidResult> {
  if (!activeBreaker) {
    const provider = getKycProvider();
    activeBreaker = new CircuitBreaker(
      (input: VerifyNidInput) => verifyNidWithRetry(provider, input, 2),
      {
        timeout: 25_000,
        errorThresholdPercentage: 50,
        resetTimeout: 30_000
      }
    );
  }
  return activeBreaker;
}

export function setKycProvider(provider: KycProvider | null): void {
  activeProvider = provider;
  activeBreaker = null;
}
