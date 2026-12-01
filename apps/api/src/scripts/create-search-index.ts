import 'dotenv/config';

import { connectMongo, disconnectMongo } from '../config/mongo.js';
import { Listing } from '../models/index.js';
import { logger } from '../utils/logger.js';

export const LISTING_ATLAS_SEARCH_INDEX_NAME = 'listing_search_v1';

export const LISTING_ATLAS_SEARCH_DEFINITION = {
  mappings: {
    dynamic: false,
    fields: {
      title: {
        type: 'string',
        analyzer: 'lucene.standard',
        multi: {
          autocomplete: {
            type: 'autocomplete',
            tokenization: 'edgeGram',
            minGrams: 2,
            maxGrams: 15
          }
        }
      },
      description: {
        type: 'string',
        analyzer: 'lucene.standard'
      },
      categoryId: {
        type: 'objectId'
      },
      condition: {
        type: 'token'
      },
      status: {
        type: 'token'
      },
      price: {
        type: 'number',
        facet: true
      },
      createdAt: {
        type: 'date'
      },
      location: {
        type: 'geo'
      },
      address: {
        type: 'document',
        fields: {
          division: { type: 'token' },
          district: { type: 'token' },
          thana: { type: 'token' }
        }
      },
      attributes: {
        type: 'document',
        dynamic: true
      }
    }
  }
} as const;

export async function ensureListingAtlasSearchIndex(): Promise<void> {
  try {
    const existing = await Listing.collection
      .listSearchIndexes(LISTING_ATLAS_SEARCH_INDEX_NAME)
      .toArray();

    if (existing.length > 0) {
      await Listing.collection.updateSearchIndex(
        LISTING_ATLAS_SEARCH_INDEX_NAME,
        LISTING_ATLAS_SEARCH_DEFINITION
      );
      logger.info(
        { index: LISTING_ATLAS_SEARCH_INDEX_NAME },
        'Updated existing MongoDB Atlas Search index'
      );
    } else {
      await Listing.collection.createSearchIndex({
        name: LISTING_ATLAS_SEARCH_INDEX_NAME,
        definition: LISTING_ATLAS_SEARCH_DEFINITION
      });
      logger.info(
        { index: LISTING_ATLAS_SEARCH_INDEX_NAME },
        'Created MongoDB Atlas Search index'
      );
    }
  } catch (err) {
    logger.warn(
      { err, index: LISTING_ATLAS_SEARCH_INDEX_NAME },
      'Atlas Search index management is not supported on non-Atlas MongoDB instances; skipping'
    );
  }
}

async function main(): Promise<void> {
  await connectMongo();
  try {
    await ensureListingAtlasSearchIndex();
  } finally {
    await disconnectMongo();
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  main().catch((err) => {
    logger.error({ err }, 'Atlas Search index script failed');
    process.exit(1);
  });
}
