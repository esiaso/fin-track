/**
 * Where approved price changes go: CliniTrack's inbound endpoint for FinTrack
 * (`<CliniTrack API>/api/v1/integration/inbound/fintrack`) with its FINTRACK_INBOUND_TOKEN. Null when not set: price
 * changes then count in FinTrack as soon as they are approved.
 */
export function cliniTrackTarget(): { url: string; token: string } | null {
  const url = process.env.CLINITRACK_INBOUND_URL ?? '';
  const token = process.env.CLINITRACK_INBOUND_TOKEN ?? '';
  return url && token ? { url, token } : null;
}
