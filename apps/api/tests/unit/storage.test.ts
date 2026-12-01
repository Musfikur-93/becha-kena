import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryStorageAdapter, R2StorageAdapter } from '../../src/adapters/storage/index.js';
import { config } from '../../src/config/env.js';
import {
  buildAppealEvidenceKey,
  buildAvatarKey,
  buildChatMediaKey,
  buildKycKey,
  buildListingPhotoKey,
  buildRecoverySelfieKey,
  buildWarrantKey,
  publicUrl
} from '../../src/utils/storageKeys.js';

describe('Phase B07: Object Storage Adapter & Key Builders', () => {
  let storage: InMemoryStorageAdapter;

  beforeEach(() => {
    storage = new InMemoryStorageAdapter();
  });

  it('puts, heads, gets, presigns, and deletes objects in InMemoryStorageAdapter', async () => {
    const key = buildListingPhotoKey('user123');
    const buf = Buffer.from('webp-binary-data');

    expect(await storage.headObject(config.R2_PUBLIC_BUCKET, key)).toBeNull();

    await storage.putObject(config.R2_PUBLIC_BUCKET, key, buf, 'image/webp', {
      cacheControl: 'public, max-age=31536000, immutable'
    });

    const head = await storage.headObject(config.R2_PUBLIC_BUCKET, key);
    expect(head).toEqual({ size: buf.length, contentType: 'image/webp' });

    const fetched = await storage.getObject(config.R2_PUBLIC_BUCKET, key);
    expect(fetched.equals(buf)).toBe(true);

    const putUrl = await storage.presignPut(config.R2_PRIVATE_BUCKET, 'kyc/a.enc', 'image/jpeg', 300);
    expect(putUrl).toContain('X-Amz-Signature=');
    expect(putUrl).toContain('X-Amz-Expires=300');

    const getUrl = await storage.presignGet(config.R2_PRIVATE_BUCKET, 'kyc/a.enc', 900, {
      noStore: true
    });
    expect(getUrl).toContain('no-store');
    expect(getUrl).toContain('X-Amz-Expires=900');

    await storage.deleteObject(config.R2_PUBLIC_BUCKET, key);
    expect(await storage.headObject(config.R2_PUBLIC_BUCKET, key)).toBeNull();
  });

  it('builds safe randomized keys without user-supplied filenames or path traversal', () => {
    const kycKey = buildKycKey('u1', 'front');
    expect(kycKey).toMatch(/^kyc\/u1\/front_[a-f0-9-]+\.enc$/);
    expect(buildRecoverySelfieKey('u1')).toMatch(/^kyc\/u1\/recovery_[a-f0-9-]+\.enc$/);
    expect(buildChatMediaKey('t1')).toMatch(/^chat\/t1\/[a-f0-9-]+\.webp$/);
    expect(buildAvatarKey('u1')).toMatch(/^avatars\/u1\/[a-f0-9-]+\.webp$/);
    expect(buildAppealEvidenceKey('a1', '../png')).toMatch(/^appeals\/a1\/[a-f0-9-]+\.png$/);
    expect(buildWarrantKey('../../DMP/2026?x=1')).toBe('warrants/______DMP_2026_x_1.zip');
    expect(publicUrl('listings/u1/abc.webp')).toBe(`${config.CDN_BASE_URL}/listings/u1/abc.webp`);
  });

  it('instantiates R2StorageAdapter cleanly and generates presigned GET with no-store', async () => {
    const r2 = new R2StorageAdapter({ enableSseAes256: true });
    const signedPut = await r2.presignPut('bk-private', 'kyc/u1/front.enc', 'image/jpeg', 300);
    const signedGet = await r2.presignGet('bk-private', 'kyc/u1/front.enc', 900, {
      noStore: true
    });
    expect(signedPut).toContain('X-Amz-Signature=');
    expect(signedGet).toContain('response-cache-control=no-store');
  });

  it.skipIf(!process.env['RUN_MINIO_TESTS'])(
    'uploads and retrieves an object against live Docker MinIO',
    async () => {
      const r2 = new R2StorageAdapter({ enableSseAes256: false });
      const key = buildListingPhotoKey('minio-smoke');
      await r2.putObject(config.R2_PUBLIC_BUCKET, key, Buffer.from('hello'), 'text/plain');
      const data = await r2.getObject(config.R2_PUBLIC_BUCKET, key);
      expect(data.toString()).toBe('hello');
      await r2.deleteObject(config.R2_PUBLIC_BUCKET, key);
    }
  );
});
