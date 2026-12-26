import { z } from 'zod';

export const Lat = z.number().min(-90).max(90);
export const Lng = z.number().min(-180).max(180);

/** Accepts common spellings of coordinates, since the brief does not fix one. */
export const PointInput = z.preprocess(
  (v) => {
    if (typeof v !== 'object' || v === null) return v;
    const o = v as Record<string, unknown>;
    return { ...o, lat: o.lat ?? o.latitude, lng: o.lng ?? o.lon ?? o.longitude };
  },
  z.object({ lat: Lat, lng: Lng }),
);

export const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    request_id: z.string(),
  }),
});

const errors = [400, 401, 403, 404, 409, 429] as const;
type ErrorCode = (typeof errors)[number];
/** Documents which errors a route can return; all share one body. */
export const errorResponses = <C extends ErrorCode>(...codes: C[]) =>
  Object.fromEntries(codes.map((c) => [c, ErrorBody])) as Record<C, typeof ErrorBody>;

export const bearer = [{ bearerAuth: [] }];
