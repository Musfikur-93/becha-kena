import type { KycStatus, UserRole, UserStatus, VerificationType } from '@becha-kena/shared';
import { LIMITS } from '@becha-kena/shared';

import type { IIdentityVerification, IUser } from '../../models/index.js';

export interface AuthUserDto {
  _id: string;
  phoneNumber: string;
  role: UserRole;
  status: UserStatus;
  activeListingCount: number;
  trustScore: number;
  completedDealsCount: number;
  sellerProfile: {
    displayName: string | null;
    isSellerVerified: boolean;
    kycStatus: KycStatus;
    avatarUrl: string | null;
  };
}

export interface MeUserDto extends AuthUserDto {
  phoneVerified: boolean;
  hasAccountPin: boolean;
  maxListingQuota: number;
  manualLocation: {
    division: string | null;
    district: string | null;
    thana: string | null;
  } | null;
  sellerProfile: {
    displayName: string | null;
    bio: string | null;
    businessName: string | null;
    avatarUrl: string | null;
    kycStatus: KycStatus;
    isSellerVerified: boolean;
    verifiedAt: string | null;
  };
  notificationPrefs: {
    newMessage: boolean;
    offerUpdates: boolean;
    listingExpiry: boolean;
    dealConfirmation: boolean;
  };
  lastActiveAt: string;
  createdAt: string;
}

export interface PublicProfileDto {
  _id: string;
  displayName: string;
  bio: string | null;
  businessName: string | null;
  avatarUrl: string | null;
  isSellerVerified: boolean;
  verificationBadge: 'NID_VERIFIED' | 'GUARDIAN_VERIFIED' | null;
  trustScore: number;
  badgeLabel: string;
  completedDealsCount: number;
  memberSince: string;
  thana: string | null;
  district: string | null;
}

export function toAuthUserDto(user: IUser): AuthUserDto {
  return {
    _id: user._id.toString(),
    phoneNumber: user.phoneNumber,
    role: user.role,
    status: user.status,
    activeListingCount: user.activeListingCount,
    trustScore: user.trustScore,
    completedDealsCount: user.completedDealsCount,
    sellerProfile: {
      displayName: user.sellerProfile.displayName ?? null,
      isSellerVerified: user.sellerProfile.isSellerVerified,
      kycStatus: user.sellerProfile.kycStatus,
      avatarUrl: user.sellerProfile.avatarUrl ?? null
    }
  };
}

export function toMeUserDto(user: IUser): MeUserDto {
  const hasLocation =
    Boolean(user.manualLocation?.division) ||
    Boolean(user.manualLocation?.district) ||
    Boolean(user.manualLocation?.thana);

  return {
    ...toAuthUserDto(user),
    phoneVerified: user.phoneVerified,
    hasAccountPin: Boolean(user.accountPinHash),
    maxListingQuota: LIMITS.LISTING_QUOTA,
    manualLocation: hasLocation
      ? {
          division: user.manualLocation?.division ?? null,
          district: user.manualLocation?.district ?? null,
          thana: user.manualLocation?.thana ?? null
        }
      : null,
    sellerProfile: {
      displayName: user.sellerProfile.displayName ?? null,
      bio: user.sellerProfile.bio ?? null,
      businessName: user.sellerProfile.businessName ?? null,
      avatarUrl: user.sellerProfile.avatarUrl ?? null,
      kycStatus: user.sellerProfile.kycStatus,
      isSellerVerified: user.sellerProfile.isSellerVerified,
      verifiedAt: user.sellerProfile.verifiedAt ? user.sellerProfile.verifiedAt.toISOString() : null
    },
    notificationPrefs: {
      newMessage: user.notificationPrefs.newMessage,
      offerUpdates: user.notificationPrefs.offerUpdates,
      listingExpiry: user.notificationPrefs.listingExpiry,
      dealConfirmation: user.notificationPrefs.dealConfirmation
    },
    lastActiveAt: user.lastActiveAt.toISOString(),
    createdAt: user.createdAt.toISOString()
  };
}

export function toPublicProfileDto(
  user: IUser,
  verificationType?: VerificationType | null
): PublicProfileDto {
  const isNewSeller = user.trustScore === 0 && user.completedDealsCount === 0;
  const badgeLabel = isNewSeller ? 'New Seller' : `${user.trustScore.toFixed(1)} ★`;

  let verificationBadge: 'NID_VERIFIED' | 'GUARDIAN_VERIFIED' | null = null;
  if (user.sellerProfile.isSellerVerified) {
    verificationBadge =
      verificationType === 'MINOR_GUARDIAN' ? 'GUARDIAN_VERIFIED' : 'NID_VERIFIED';
  }

  return {
    _id: user._id.toString(),
    displayName: user.sellerProfile.displayName ?? 'Becha-Kena Member',
    bio: user.sellerProfile.bio ?? null,
    businessName: user.sellerProfile.businessName ?? null,
    avatarUrl: user.sellerProfile.avatarUrl ?? null,
    isSellerVerified: user.sellerProfile.isSellerVerified,
    verificationBadge,
    trustScore: user.trustScore,
    badgeLabel,
    completedDealsCount: user.completedDealsCount,
    memberSince: user.createdAt.toISOString(),
    thana: user.manualLocation?.thana ?? null,
    district: user.manualLocation?.district ?? null
  };
}

export function toKycStatusDto(kyc: IIdentityVerification, isSellerVerified: boolean) {
  return {
    verificationId: kyc._id.toString(),
    verificationType: kyc.verificationType,
    status: kyc.status,
    isSellerVerified,
    rejectionReason: kyc.rejectionReason ?? null,
    submittedAt: kyc.submittedAt.toISOString(),
    verifiedAt: kyc.verifiedAt ? kyc.verifiedAt.toISOString() : null
  };
}
