import type { ListingCondition, SearchSort } from '@becha-kena/shared';
import type { Types } from 'mongoose';

export interface SearchListingCard {
  _id: string;
  title: string;
  price: number;
  condition: ListingCondition;
  isNegotiable: boolean;
  coverImageUrl: string;
  images: Array<{ cdnUrl: string; sortOrder: number }>;
  address: {
    division: string;
    district: string;
    thana: string;
  };
  distanceKm: number | null;
  maskedPhone: string;
  sellerSnapshot: {
    displayName: string;
    isSellerVerified: boolean;
    trustScore: number;
    avatarUrl?: string | null;
  };
  createdAt: string;
}

export type DecodedSearchCursor =
  | { sort: 'nearest'; distanceMeters: number; id: string }
  | { sort: 'newest'; createdAt: string; id: string }
  | { sort: 'price_asc' | 'price_desc'; price: number; id: string };

export interface ResolvedSearchParams {
  q?: string;
  categoryIds?: Types.ObjectId[];
  center: [number, number] | null; // [lng, lat]
  radiusKm: number;
  division?: string;
  district?: string;
  thana?: string;
  applyAddressFilter: boolean;
  condition?: ListingCondition;
  minPrice?: number;
  maxPrice?: number;
  attributes: Record<string, string | number | boolean>;
  sort: SearchSort;
  cursor?: DecodedSearchCursor;
  limit: number;
}

export interface ProviderSearchOutput {
  items: SearchListingCard[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface SearchProvider {
  search(params: ResolvedSearchParams): Promise<ProviderSearchOutput>;
}
