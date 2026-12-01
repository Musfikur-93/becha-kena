import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ERROR_CODES } from '@becha-kena/shared';

import { AppError } from '../utils/AppError.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface RawThana {
  name: string;
  centroid: [number, number];
}

interface RawDistrict {
  name: string;
  centroid: [number, number];
  thanas: RawThana[];
}

interface RawDivision {
  name: string;
  districts: RawDistrict[];
}

interface RawGeoDataset {
  divisions: RawDivision[];
}

export interface FormattedThana {
  name: string;
  centroid: { longitude: number; latitude: number };
}

export interface FormattedDistrict {
  name: string;
  thanas: FormattedThana[];
}

export interface FormattedDivision {
  name: string;
  districts: FormattedDistrict[];
}

interface FlattenedThana {
  division: string;
  district: string;
  thana: string;
  longitude: number;
  latitude: number;
}

const EARTH_RADIUS_KM = 6371;
const REVERSE_GEOCODE_MAX_KM = 15;

export function haversineDistanceKm(
  lng1: number,
  lat1: number,
  lng2: number,
  lat2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

function loadGeoDataset(): RawGeoDataset {
  const candidatePaths = [
    path.join(__dirname, '../data/bd-geo.json'),
    path.resolve(process.cwd(), 'src/data/bd-geo.json'),
    path.resolve(process.cwd(), 'apps/api/src/data/bd-geo.json')
  ];

  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, 'utf-8');
      return JSON.parse(raw) as RawGeoDataset;
    }
  }

  throw new Error('bd-geo.json dataset could not be located.');
}

export class GeoService {
  private readonly dataset: RawGeoDataset;
  private readonly flatThanas: FlattenedThana[];

  constructor() {
    this.dataset = loadGeoDataset();
    this.flatThanas = [];
    for (const div of this.dataset.divisions) {
      for (const dist of div.districts) {
        for (const thana of dist.thanas) {
          this.flatThanas.push({
            division: div.name,
            district: dist.name,
            thana: thana.name,
            longitude: thana.centroid[0],
            latitude: thana.centroid[1]
          });
        }
      }
    }
  }

  getLocations(filters: { division?: string; district?: string } = {}): {
    divisions: FormattedDivision[];
  } {
    const divQuery = filters.division?.trim().toLowerCase();
    const distQuery = filters.district?.trim().toLowerCase();

    const divisions = this.dataset.divisions
      .filter((d) => !divQuery || d.name.toLowerCase() === divQuery)
      .map((d) => ({
        name: d.name,
        districts: d.districts
          .filter((dist) => !distQuery || dist.name.toLowerCase() === distQuery)
          .map((dist) => ({
            name: dist.name,
            thanas: dist.thanas.map((t) => ({
              name: t.name,
              centroid: {
                longitude: t.centroid[0],
                latitude: t.centroid[1]
              }
            }))
          }))
      }))
      .filter((d) => d.districts.length > 0);

    return { divisions };
  }

  thanaCentroid(division: string, district: string, thana: string): [number, number] {
    const divLower = division.trim().toLowerCase();
    const distLower = district.trim().toLowerCase();
    const thanaLower = thana.trim().toLowerCase();

    const match = this.flatThanas.find(
      (item) =>
        item.division.toLowerCase() === divLower &&
        item.district.toLowerCase() === distLower &&
        item.thana.toLowerCase() === thanaLower
    );

    if (!match) {
      throw AppError.badRequest(
        `Unknown Bangladesh location: ${thana}, ${district}, ${division}.`,
        ERROR_CODES.VALIDATION_ERROR,
        [
          {
            field: 'address',
            code: 'INVALID_LOCATION',
            message: 'Division, district, or thana does not match Bangladesh location catalog.'
          }
        ]
      );
    }

    return [match.longitude, match.latitude];
  }

  districtCentroid(division: string | undefined, district: string): [number, number] | null {
    const divLower = division?.trim().toLowerCase();
    const distLower = district.trim().toLowerCase();

    for (const div of this.dataset.divisions) {
      if (divLower && div.name.toLowerCase() !== divLower) continue;
      for (const dist of div.districts) {
        if (dist.name.toLowerCase() === distLower) {
          return [dist.centroid[0], dist.centroid[1]];
        }
      }
    }
    return null;
  }

  reverseGeocode(
    longitude: number,
    latitude: number
  ): { division: string; district: string; thana: string; distanceKm: number } | null {
    let best: FlattenedThana | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const item of this.flatThanas) {
      const d = haversineDistanceKm(longitude, latitude, item.longitude, item.latitude);
      if (d < bestDistance) {
        bestDistance = d;
        best = item;
      }
    }

    if (!best || bestDistance > REVERSE_GEOCODE_MAX_KM) {
      return null;
    }

    return {
      division: best.division,
      district: best.district,
      thana: best.thana,
      distanceKm: Number(bestDistance.toFixed(2))
    };
  }
}

export const geoService = new GeoService();
