import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';

import { buildAtlasSearchPipeline } from '../../src/services/search/atlasSearchProvider.js';

describe('Phase B12 Unit: AtlasSearchProvider pipeline JSON', () => {
  it('generates a $search compound stage with fuzzy/autocomplete, geoWithin circle, price range, attributes, and safe projection', () => {
    const catId = new Types.ObjectId();
    const pipeline = buildAtlasSearchPipeline({
      q: 'iphone',
      categoryIds: [catId],
      center: [90.4125, 23.8103],
      radiusKm: 10,
      applyAddressFilter: false,
      condition: 'used_like_new',
      minPrice: 30000,
      maxPrice: 90000,
      attributes: { brand: 'Apple' },
      sort: 'price_asc',
      limit: 20
    });

    const firstStage = pipeline[0] as unknown as {
      $search: {
        index: string;
        compound: {
          filter: Record<string, unknown>[];
          must: Record<string, unknown>[];
        };
      };
    };

    expect(firstStage.$search.index).toBe('listing_search_v1');
    expect(firstStage.$search.compound.filter).toEqual(
      expect.arrayContaining([
        { equals: { path: 'status', value: 'active' } },
        { in: { path: 'categoryId', value: [catId] } },
        { equals: { path: 'condition', value: 'used_like_new' } },
        { range: { path: 'price', gte: 30000, lte: 90000 } },
        {
          geoWithin: {
            path: 'location',
            circle: {
              center: { type: 'Point', coordinates: [90.4125, 23.8103] },
              radius: 10000
            }
          }
        },
        { equals: { path: 'attributes.brand', value: 'Apple' } }
      ])
    );
    expect(firstStage.$search.compound.must).toHaveLength(1);
    expect(pipeline[1]).toEqual({ $sort: { price: 1, _id: 1 } });
    expect(pipeline[2]).toEqual({ $limit: 21 });

    const projectStage = pipeline[3] as { $project: Record<string, unknown> };
    expect(projectStage.$project['location']).toBeUndefined();
    expect(projectStage.$project['contactPhone']).toBeUndefined();
    expect(projectStage.$project['maskedPhone']).toBeDefined();
  });
});
