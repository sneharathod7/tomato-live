export interface Point {
  lat: number;
  lng: number;
}

/** Straight-line distance is shorter than the road; city roads add roughly 30%. */
const ROAD_FACTOR = 1.3;
/** About 21.6 km/h, a typical two-wheeler average in city traffic. */
const SPEED_METERS_PER_SECOND = 6;
/** Parking, handover and walking at each stop. */
export const HANDLING_SECONDS = 60;

const rad = (deg: number) => (deg * Math.PI) / 180;

export function distanceMeters(a: Point, b: Point): number {
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const travelSeconds = (a: Point, b: Point) =>
  (distanceMeters(a, b) * ROAD_FACTOR) / SPEED_METERS_PER_SECOND;

/** Move a point by metres. Accurate enough at city scale. */
export const offsetPoint = (p: Point, northM: number, eastM: number): Point => ({
  lat: p.lat + northM / 111_320,
  lng: p.lng + eastM / (111_320 * Math.cos(rad(p.lat))),
});
