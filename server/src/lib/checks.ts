import { badRequest } from './http.js';

/** Working hours and call limits must make sense together (checked against the saved values for partial edits). */
export function checkHoursAndLimits(v: { hoursStart?: string | null; hoursEnd?: string | null; minCallsPerDay?: number | null; maxCallsPerDay?: number | null }) {
  if (v.hoursStart && v.hoursEnd && v.hoursStart >= v.hoursEnd) throw badRequest('Work hours must end after they start');
  if (v.minCallsPerDay != null && v.maxCallsPerDay != null && v.maxCallsPerDay > 0 && v.minCallsPerDay > v.maxCallsPerDay) throw badRequest('Minimum calls per day can’t be more than the maximum');
}
