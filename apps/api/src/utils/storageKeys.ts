import crypto from 'node:crypto';

import { config } from '../config/env.js';

export function buildKycKey(userId: string, part: 'front' | 'back' | 'selfie'): string {
  return `kyc/${userId}/${part}_${crypto.randomUUID()}.enc`;
}

export function buildRecoverySelfieKey(userId: string): string {
  return `kyc/${userId}/recovery_${crypto.randomUUID()}.enc`;
}

export function buildListingPhotoKey(userId: string): string {
  return `listings/${userId}/${crypto.randomUUID()}.webp`;
}

export function buildChatMediaKey(threadId: string): string {
  return `chat/${threadId}/${crypto.randomUUID()}.webp`;
}

export function buildAvatarKey(userId: string): string {
  return `avatars/${userId}/${crypto.randomUUID()}.webp`;
}

export function buildAppealEvidenceKey(appealTempId: string, ext = 'webp'): string {
  const safeExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'webp';
  return `appeals/${appealTempId}/${crypto.randomUUID()}.${safeExt}`;
}

export function buildWarrantKey(reference: string): string {
  const safeRef = reference.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || crypto.randomUUID();
  return `warrants/${safeRef}.zip`;
}

export function publicUrl(key: string): string {
  const base = config.CDN_BASE_URL.replace(/\/+$/, '');
  const normalizedKey = key.replace(/^\/+/, '');
  return `${base}/${normalizedKey}`;
}
