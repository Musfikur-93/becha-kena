import crypto from 'node:crypto';

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { config } from '../../config/env.js';

export interface PresignGetOptions {
  noStore?: boolean;
}

export interface PutObjectOptions {
  cacheControl?: string;
  serverSideEncryption?: boolean;
}

export interface HeadObjectResult {
  size: number;
  contentType: string;
}

export interface ObjectStorage {
  presignPut(
    bucket: string,
    key: string,
    contentType: string,
    expiresSec: number
  ): Promise<string>;
  presignGet(
    bucket: string,
    key: string,
    expiresSec: number,
    opts?: PresignGetOptions
  ): Promise<string>;
  putObject(
    bucket: string,
    key: string,
    body: Buffer,
    contentType: string,
    opts?: PutObjectOptions
  ): Promise<void>;
  getObject(bucket: string, key: string): Promise<Buffer>;
  headObject(bucket: string, key: string): Promise<HeadObjectResult | null>;
  deleteObject(bucket: string, key: string): Promise<void>;
}

export class R2StorageAdapter implements ObjectStorage {
  private readonly client: S3Client;
  private readonly enableSseAes256: boolean;

  constructor(options: { client?: S3Client; enableSseAes256?: boolean } = {}) {
    this.client =
      options.client ??
      new S3Client({
        region: 'auto',
        endpoint: config.R2_ENDPOINT,
        forcePathStyle: true,
        credentials: {
          accessKeyId: config.R2_ACCESS_KEY_ID,
          secretAccessKey: config.R2_SECRET_ACCESS_KEY
        }
      });
    this.enableSseAes256 = options.enableSseAes256 ?? config.NODE_ENV === 'production';
  }

  async presignPut(
    bucket: string,
    key: string,
    contentType: string,
    expiresSec: number
  ): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType,
      ...(this.enableSseAes256 ? { ServerSideEncryption: 'AES256' } : {})
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresSec });
  }

  async presignGet(
    bucket: string,
    key: string,
    expiresSec: number,
    opts: PresignGetOptions = {}
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(opts.noStore ? { ResponseCacheControl: 'no-store, private' } : {})
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresSec });
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer,
    contentType: string,
    opts: PutObjectOptions = {}
  ): Promise<void> {
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      ...(opts.cacheControl ? { CacheControl: opts.cacheControl } : {}),
      ...(opts.serverSideEncryption && this.enableSseAes256
        ? { ServerSideEncryption: 'AES256' }
        : {})
    });
    await this.client.send(command);
  }

  async getObject(bucket: string, key: string): Promise<Buffer> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!res.Body) {
      throw new Error(`Object ${bucket}/${key} has an empty body.`);
    }
    const bytes = await res.Body.transformToByteArray();
    return Buffer.from(bytes);
  }

  async headObject(bucket: string, key: string): Promise<HeadObjectResult | null> {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return {
        size: res.ContentLength ?? 0,
        contentType: res.ContentType ?? 'application/octet-stream'
      };
    } catch (err: unknown) {
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      if (status === 404 || (err as { name?: string })?.name === 'NotFound') {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }
}

interface InMemoryEntry {
  body: Buffer;
  contentType: string;
  cacheControl?: string;
}

export class InMemoryStorageAdapter implements ObjectStorage {
  private readonly store = new Map<string, InMemoryEntry>();

  private pathFor(bucket: string, key: string): string {
    return `${bucket}/${key}`;
  }

  async presignPut(
    bucket: string,
    key: string,
    contentType: string,
    expiresSec: number
  ): Promise<string> {
    const sig = crypto.randomBytes(16).toString('hex');
    const base = bucket === config.R2_PRIVATE_BUCKET ? 'https://r2-private.bechakena.test' : 'https://r2-public.bechakena.test';
    return `${base}/${key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=mock&X-Amz-Expires=${expiresSec}&X-Amz-Signature=${sig}&contentType=${encodeURIComponent(contentType)}`;
  }

  async presignGet(
    bucket: string,
    key: string,
    expiresSec: number,
    opts: PresignGetOptions = {}
  ): Promise<string> {
    const sig = crypto.randomBytes(16).toString('hex');
    const cacheParam = opts.noStore ? '&response-cache-control=no-store%2C%20private' : '';
    return `https://r2-private.bechakena.test/${bucket}/${key}?X-Amz-Expires=${expiresSec}&X-Amz-Signature=${sig}${cacheParam}`;
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer,
    contentType: string,
    opts: PutObjectOptions = {}
  ): Promise<void> {
    this.store.set(this.pathFor(bucket, key), {
      body: Buffer.from(body),
      contentType,
      cacheControl: opts.cacheControl
    });
  }

  async getObject(bucket: string, key: string): Promise<Buffer> {
    const entry = this.store.get(this.pathFor(bucket, key));
    if (!entry) {
      throw new Error(`Object not found: ${bucket}/${key}`);
    }
    return Buffer.from(entry.body);
  }

  async headObject(bucket: string, key: string): Promise<HeadObjectResult | null> {
    const entry = this.store.get(this.pathFor(bucket, key));
    if (!entry) return null;
    return { size: entry.body.length, contentType: entry.contentType };
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    this.store.delete(this.pathFor(bucket, key));
  }

  clear(): void {
    this.store.clear();
  }
}

let activeStorage: ObjectStorage | null = null;

export function getStorage(): ObjectStorage {
  if (!activeStorage) {
    activeStorage =
      config.NODE_ENV === 'test' ? new InMemoryStorageAdapter() : new R2StorageAdapter();
  }
  return activeStorage;
}

export function setStorage(adapter: ObjectStorage | null): void {
  activeStorage = adapter;
}
