export interface Point {
    lat: number;
    lng: number;
}

const EARTH_RADIUS_M = 6_371_000;
const ROAD_FACTOR = 1.3;
const rad = (deg: number) => (deg * Math.PI) / 180;

export function haversineM(a: Point, b: Point): number {
    const h =
        Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
        Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Straight-line distance stretched for real roads, at average city speed. */
export const travelSeconds = (a: Point, b: Point, speedKmh: number) =>
    Math.round((haversineM(a, b) * ROAD_FACTOR) / ((speedKmh * 1000) / 3600));
