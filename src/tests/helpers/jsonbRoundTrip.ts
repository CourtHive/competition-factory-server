/**
 * What a value becomes after passing through a JSONB column: serialised, then parsed. Not a deep copy (use
 * structuredClone for that): a test uses it to show a value survives storage as JSON, so `undefined` members, Dates and
 * class instances are meant to change here, exactly as they would in Postgres.
 */
export function jsonbRoundTrip<T>(value: T): T {
  const stored = JSON.stringify(value);
  return JSON.parse(stored);
}
