import { z } from 'zod';

export const Lat = z.number().min(-90).max(90);
export const Lng = z.number().min(-180).max(180);

export const asObject = (v: unknown) =>
  (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined);

/**
 * Finds coordinates in an object, under any common spelling and up to two levels down
 * ({lat, lng}, {latitude, longitude}, {location: {lat, lng}}). Returns undefined if there are none.
 */
export function findPoint(v: unknown, depth = 2): { lat: unknown; lng: unknown } | undefined {
  const o = asObject(v);
  if (!o) return undefined;
  const lat = o.lat ?? o.latitude;
  const lng = o.lng ?? o.lon ?? o.longitude;
  if (lat !== undefined || lng !== undefined) return { lat, lng };
  return depth > 0 ? findPoint(o.location ?? o.coordinates ?? o.position, depth - 1) : undefined;
}

/** Accepts common spellings of coordinates, since the brief does not fix one. */
export const PointInput = z.preprocess(
  (v) => findPoint(v) ?? v,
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
