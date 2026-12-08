// Re-dating the public demo seed (issue 0076). Each visitor's copy of the seed is moved
// in time at session start so its newest answer was completed "now", which keeps the
// seeded due redo, the merge suggestion and the 能力變化 series on any day. Pure: no I/O
// and no clock; the caller passes `now` (epoch milliseconds).

// A full ISO time as toISOString writes it, and nothing else: "soon", a number, null, a
// date without time or a calendar date that does not exist are not times to move.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_DATE_MS = 8.64e15;
const isObject = value => value !== null && typeof value === 'object';
const isIsoTime = value => typeof value === 'string' && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;

// A new workspace in which every full ISO time stored under a key ending in `At` moves by
// one constant, chosen so the newest `completedAt` of any record equals `now`. Everything
// else is copied unchanged. Returns null, and moves nothing, when the workspace cannot be
// shifted: it is not an object, no record has a full ISO `completedAt`, `now` is not a
// finite number, or any moved time would stop being a full ISO time.
export function redateWorkspace(data, now) {
  if (!Number.isFinite(now) || !isObject(data) || Array.isArray(data)) return null;
  let newest = -Infinity;
  for (const record of isObject(data.records) ? Object.values(data.records) : []) {
    if (isObject(record) && isIsoTime(record.completedAt)) newest = Math.max(newest, Date.parse(record.completedAt));
  }
  if (newest === -Infinity) return null;
  const offset = now - newest;
  let shiftable = true;
  const move = value => {
    const time = Date.parse(value) + offset;
    const moved = Math.abs(time) <= MAX_DATE_MS ? new Date(time).toISOString() : null;
    if (!isIsoTime(moved)) shiftable = false;
    return moved;
  };
  // Object.fromEntries defines own properties, so a stored "__proto__" key stays a key.
  const copy = value => {
    if (!isObject(value)) return value;
    if (Array.isArray(value)) return value.map(copy);
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, key.endsWith('At') && isIsoTime(child) ? move(child) : copy(child)]));
  };
  const shifted = copy(data);
  return shiftable ? shifted : null;
}
