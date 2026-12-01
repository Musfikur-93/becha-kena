import type { Request, Response } from 'express';

import { geoService } from '../../services/geo.service.js';
import { ok } from '../../utils/response.js';

export const getGeoLocationsController = async (req: Request, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  const division =
    typeof req.query['division'] === 'string' ? req.query['division'] : undefined;
  const district =
    typeof req.query['district'] === 'string' ? req.query['district'] : undefined;

  const data = geoService.getLocations({ division, district });
  ok(res, data);
};
