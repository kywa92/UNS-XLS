/**
 * Positions, and the unit's way of typing and showing them.
 *
 * Display: `N 33 40.89` and `W117 51.90` (degrees, minutes, hundredths of a minute),
 * ten characters each. Entry: the hemisphere letter then digits only,
 * `N334089` and `W1175190`.
 */

/** Degrees; north and east are positive. */
export interface Position {
  lat: number;
  lon: number;
}

/** Mean radius of the earth in nautical miles. */
export const EARTH_RADIUS_NM = 3440.065;

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/** Split an absolute angle into whole degrees and minutes rounded to hundredths, carrying 60.00 into the degree. */
function degreesMinutes(angle: number): { degrees: number; minutes: string } {
  let degrees = Math.floor(angle);
  let hundredths = Math.round((angle - degrees) * 6000);
  if (hundredths >= 6000) {
    hundredths -= 6000;
    degrees += 1;
  }
  return { degrees, minutes: `${two(Math.floor(hundredths / 100))}.${two(hundredths % 100)}` };
}

/** `N 33 40.89` */
export function formatLatitude(lat: number): string {
  const { degrees, minutes } = degreesMinutes(Math.abs(lat));
  return `${lat < 0 ? 'S' : 'N'} ${two(degrees)} ${minutes}`;
}

/** `W117 51.90` */
export function formatLongitude(lon: number): string {
  const { degrees, minutes } = degreesMinutes(Math.abs(lon));
  return `${lon < 0 ? 'W' : 'E'}${String(degrees).padStart(3, '0')} ${minutes}`;
}

function parseAngle(digits: string, degreeDigits: number, limit: number): number | null {
  if (digits.length !== degreeDigits + 4 || !/^\d+$/.test(digits)) return null;
  const degrees = Number(digits.slice(0, degreeDigits));
  const minutes = Number(digits.slice(degreeDigits, degreeDigits + 2));
  const hundredths = Number(digits.slice(degreeDigits + 2));
  if (minutes >= 60) return null;
  const angle = degrees + (minutes + hundredths / 100) / 60;
  return angle <= limit ? angle : null;
}

/** `N334089` gives 33.6815. Returns null for anything that is not a valid latitude entry. */
export function parseLatitudeEntry(text: string): number | null {
  const hemisphere = text[0];
  if (hemisphere !== 'N' && hemisphere !== 'S') return null;
  const angle = parseAngle(text.slice(1), 2, 90);
  if (angle === null) return null;
  return hemisphere === 'S' ? -angle : angle;
}

/** `W1175190` gives -117.865. Returns null for anything that is not a valid longitude entry. */
export function parseLongitudeEntry(text: string): number | null {
  const hemisphere = text[0];
  if (hemisphere !== 'E' && hemisphere !== 'W') return null;
  const angle = parseAngle(text.slice(1), 3, 180);
  if (angle === null) return null;
  return hemisphere === 'W' ? -angle : angle;
}

/** Difference between two latitudes, or two longitudes, in arc-minutes (the short way round). */
export function arcMinutesApart(a: number, b: number): number {
  let difference = Math.abs(a - b) % 360;
  if (difference > 180) difference = 360 - difference;
  return difference * 60;
}

/** Great-circle distance in nautical miles (spherical earth; used for "nearest first" ordering). */
export function distanceNm(a: Position, b: Position): number {
  const toRadians = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRadians;
  const dLon = (b.lon - a.lon) * toRadians;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRadians) * Math.cos(b.lat * toRadians) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}
