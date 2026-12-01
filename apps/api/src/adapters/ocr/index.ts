import jsqrModule from 'jsqr';
import sharp from 'sharp';
import { createWorker } from 'tesseract.js';

import { config } from '../../config/env.js';

type JsQrFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number
) => { data: string } | null;

const decodeQr: JsQrFn =
  typeof jsqrModule === 'function'
    ? (jsqrModule as unknown as JsQrFn)
    : ((jsqrModule as unknown as { default: JsQrFn }).default);

export interface OcrScanResult {
  text: string;
  hasQrCode: boolean;
}

export interface OcrProvider {
  scan(imageBuffer: Buffer, r2Key?: string): Promise<OcrScanResult>;
}

async function detectQrFromImageBuffer(imageBuffer: Buffer): Promise<boolean> {
  try {
    const { data, info } = await sharp(imageBuffer)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const code = decodeQr(new Uint8ClampedArray(data), info.width, info.height);
    return code !== null;
  } catch {
    return false;
  }
}

export class TesseractOcrAdapter implements OcrProvider {
  async scan(imageBuffer: Buffer): Promise<OcrScanResult> {
    const hasQrCode = await detectQrFromImageBuffer(imageBuffer);
    const worker = await createWorker(['eng', 'ben']);
    try {
      const { data } = await worker.recognize(imageBuffer);
      return {
        text: data.text ?? '',
        hasQrCode
      };
    } finally {
      await worker.terminate();
    }
  }
}

export class MockOcrAdapter implements OcrProvider {
  private readonly overrides = new Map<string, OcrScanResult>();

  setOverride(r2Key: string, result: OcrScanResult): void {
    this.overrides.set(r2Key, result);
  }

  clear(): void {
    this.overrides.clear();
  }

  async scan(imageBuffer: Buffer, r2Key?: string): Promise<OcrScanResult> {
    if (r2Key && this.overrides.has(r2Key)) {
      return this.overrides.get(r2Key) ?? { text: '', hasQrCode: false };
    }
    const hasQrCode = await detectQrFromImageBuffer(imageBuffer);
    return {
      text: '',
      hasQrCode
    };
  }
}

let mockOcrSingleton: MockOcrAdapter | null = null;
let activeOcrProvider: OcrProvider | null = null;

export function getMockOcrAdapter(): MockOcrAdapter {
  if (!mockOcrSingleton) {
    mockOcrSingleton = new MockOcrAdapter();
  }
  return mockOcrSingleton;
}

export function getOcrProvider(): OcrProvider {
  if (!activeOcrProvider) {
    activeOcrProvider =
      config.NODE_ENV === 'production' ? new TesseractOcrAdapter() : getMockOcrAdapter();
  }
  return activeOcrProvider;
}

export function setOcrProvider(provider: OcrProvider | null): void {
  activeOcrProvider = provider;
}
