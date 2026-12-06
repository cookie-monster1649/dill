// ── Availability Helpers ──────────────────────────────────────────────────────
//
// One answer to "can this person be picked / DM'd / listed on this date?".
// Combines three independent reasons someone is unavailable:
//
//   leave        – one-off date ranges (leaveStore, see leaveHelpers.js)
//   not_working  – recurring weekdays outside the person's working days
//   opted_out    – recurring weekdays the person has opted out of for one
//                  rotation only (e.g. works Fridays but not Sweep on Fridays)
//
// Working days and timezones live in availabilityStore, keyed channel → userId:
//   { "C123": { "U456": { "workingDays": ["mon", "tue", "wed", "thu"], "tz": "Europe/London" } } }
// No workingDays means "works every day"; no tz means "use the rotation's
// timezone", so existing channels behave as before.
//
// The timezone decides which calendar day a moment falls on for that person:
// a 06:00 Tuesday Sydney pick is still Monday afternoon in London.
//
// Opt-outs live on the rotation config so they follow renames and deletes:
//   cfg.optOutDays = { "U456": ["fri"] }
//
// Pure data functions – no Slack API calls here.

const { DateTime } = require('luxon');
const { isUserOnLeave } = require('./leaveHelpers');

// Luxon weekday (1 = Mon … 7 = Sun) → the day values stored in configs
const WEEKDAY_TO_DAY = { 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri', 6: 'sat', 7: 'sun' };

// ── Read ──────────────────────────────────────────────────────────────────────

/**
 * Returns the user's working days, or null when none are set (works every day).
 *
 * @param {object} availabilityStore - NestedStore instance (may be undefined)
 * @param {string} channel
 * @param {string} userId
 * @returns {string[]|null} e.g. ['mon', 'tue', 'wed', 'thu']
 */
function getWorkingDays(availabilityStore, channel, userId) {
  const days = availabilityStore?.data?.[channel]?.[userId]?.workingDays;
  return Array.isArray(days) ? days : null;
}

/**
 * Returns the days the user has opted out of for one rotation.
 *
 * @param {object} cfg    - Rotation config (may be null for non-rotation checks)
 * @param {string} userId
 * @returns {string[]} e.g. ['fri'], or [] when none
 */
function getOptOutDays(cfg, userId) {
  const days = cfg?.optOutDays?.[userId];
  return Array.isArray(days) ? days : [];
}

/**
 * Returns every user with working days set in a channel.
 *
 * @example
 * getChannelWorkingDays(store, 'C1') // → { U456: ['mon', 'tue', 'wed', 'thu'] }
 */
function getChannelWorkingDays(availabilityStore, channel) {
  const channelData = availabilityStore?.data?.[channel] || {};
  const result = {};
  for (const [userId, entry] of Object.entries(channelData)) {
    if (Array.isArray(entry?.workingDays)) result[userId] = entry.workingDays;
  }
  return result;
}

/**
 * Returns the user's timezone, or null when none is set.
 *
 * @returns {string|null} e.g. 'Europe/London'
 */
function getUserTimezone(availabilityStore, channel, userId) {
  return availabilityStore?.data?.[channel]?.[userId]?.tz || null;
}

/**
 * Everyone with any availability setting (working days or timezone).
 *
 * @returns {string[]} e.g. ['U456', 'U789']
 */
function getChannelAvailabilityUsers(availabilityStore, channel) {
  return Object.keys(availabilityStore?.data?.[channel] || {});
}

// ── Write ─────────────────────────────────────────────────────────────────────

/**
 * Sets a user's working days and timezone, then persists. Defaults aren't
 * stored: all seven days or no timezone simply leave that field out, and an
 * entry with nothing left is removed.
 *
 * @param {object}      availabilityStore
 * @param {string}      channel
 * @param {string}      userId
 * @param {string[]}    days     - e.g. ['mon', 'tue', 'wed', 'thu']
 * @param {string|null} [tz]     - e.g. 'Europe/London'; undefined keeps the current one
 *
 * @example
 * setWorkingDays(store, 'C1', 'U1', ['mon', 'tue'], 'Europe/London')
 * // store.data.C1.U1 → { workingDays: ['mon', 'tue'], tz: 'Europe/London' }
 */
function setWorkingDays(availabilityStore, channel, userId, days, tz = undefined) {
  // Store in calendar order regardless of the order Slack returned them
  const ordered = Object.values(WEEKDAY_TO_DAY).filter(d => days.includes(d));

  if (!availabilityStore.data[channel]) availabilityStore.data[channel] = {};
  const entry = { ...(availabilityStore.data[channel][userId] || {}) };

  if (ordered.length === 7) delete entry.workingDays;
  else entry.workingDays = ordered;

  if (tz !== undefined) {
    if (tz) entry.tz = tz;
    else delete entry.tz;
  }

  if (Object.keys(entry).length) availabilityStore.data[channel][userId] = entry;
  else delete availabilityStore.data[channel][userId];

  if (Object.keys(availabilityStore.data[channel]).length === 0) {
    delete availabilityStore.data[channel];
  }

  availabilityStore.save();
}

// ── Check ─────────────────────────────────────────────────────────────────────

/**
 * Works out which calendar day `when` is for this person. A plain date is
 * taken as-is; a moment is moved into the person's timezone first, falling
 * back to the moment's own zone (the rotation's) when they haven't set one.
 *
 * @param {string|DateTime} when - '2026-12-11' or a luxon DateTime
 * @returns {string} e.g. '2026-12-11'
 *
 * @example
 * // Tue 06:00 Sydney, for someone in London → '2026-12-07' (Monday)
 */
function localDateFor(stores, channel, userId, when) {
  if (typeof when === 'string') return when;
  const tz = getUserTimezone(stores.availabilityStore, channel, userId);
  return (tz ? when.setZone(tz) : when).toISODate();
}

/**
 * Returns why the user is unavailable at `when`, or null if available.
 * Leave wins over the recurring reasons because it's the most specific.
 *
 * Pass a DateTime for a real moment (a pick firing now) so the person's own
 * timezone is respected; pass an ISO date when the day is already fixed.
 *
 * @param {object}          stores - { leaveStore, availabilityStore }, usually `bot`
 * @param {string}          channel
 * @param {string}          userId
 * @param {string|DateTime} when   - e.g. '2026-12-11' or DateTime.now().setZone(cfg.tz)
 * @param {object}          [cfg]  - Rotation config; omit outside rotations
 * @returns {'leave'|'not_working'|'opted_out'|null}
 *
 * @example
 * getUnavailableReason(bot, 'C1', 'U1', '2026-12-11', { optOutDays: { U1: ['fri'] } })
 * // → 'opted_out'
 */
function getUnavailableReason(stores, channel, userId, when, cfg = null) {
  const isoDate = localDateFor(stores, channel, userId, when);

  if (stores.leaveStore && isUserOnLeave(stores.leaveStore, channel, userId, isoDate)) {
    return 'leave';
  }

  const day = WEEKDAY_TO_DAY[DateTime.fromISO(isoDate).weekday];

  const workingDays = getWorkingDays(stores.availabilityStore, channel, userId);
  if (workingDays && !workingDays.includes(day)) return 'not_working';

  if (getOptOutDays(cfg, userId).includes(day)) return 'opted_out';

  return null;
}

/**
 * Convenience boolean form of getUnavailableReason.
 */
function isUserUnavailable(stores, channel, userId, when, cfg = null) {
  return getUnavailableReason(stores, channel, userId, when, cfg) !== null;
}

// ── Maintenance ───────────────────────────────────────────────────────────────

/**
 * Carries opt-outs across a rotation edit, dropping anyone no longer a member.
 * Returns undefined when nothing is left so the config stays tidy.
 *
 * @param {object|undefined} optOutDays - e.g. { U1: ['fri'], U2: ['mon'] }
 * @param {string[]}         members    - e.g. ['U1']
 * @returns {object|undefined}          - e.g. { U1: ['fri'] }
 */
function keepOptOuts(optOutDays, members) {
  if (!optOutDays) return undefined;
  const kept = Object.fromEntries(
    Object.entries(optOutDays).filter(([userId, days]) => members.includes(userId) && days?.length)
  );
  return Object.keys(kept).length ? kept : undefined;
}

// ── Display ───────────────────────────────────────────────────────────────────

// Short labels for queue displays, e.g. "@Alice _(not working)_"
const REASON_LABELS = {
  leave:       'on leave',
  not_working: 'not working',
  opted_out:   'opted out',
};

module.exports = {
  WEEKDAY_TO_DAY,
  REASON_LABELS,
  getWorkingDays,
  getOptOutDays,
  getChannelWorkingDays,
  getUserTimezone,
  getChannelAvailabilityUsers,
  setWorkingDays,
  getUnavailableReason,
  isUserUnavailable,
  keepOptOuts,
};
