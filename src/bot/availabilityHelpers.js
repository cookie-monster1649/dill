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
// Working days live in availabilityStore, keyed channel → userId:
//   { "C123": { "U456": { "workingDays": ["mon", "tue", "wed", "thu"] } } }
// No entry means "works every day", so existing channels behave as before.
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

// ── Write ─────────────────────────────────────────────────────────────────────

/**
 * Sets a user's working days and persists. Choosing all seven days clears the
 * entry, since "works every day" is the default and needs no storage.
 *
 * @param {object}   availabilityStore
 * @param {string}   channel
 * @param {string}   userId
 * @param {string[]} days - e.g. ['mon', 'tue', 'wed', 'thu']
 */
function setWorkingDays(availabilityStore, channel, userId, days) {
  // Store in calendar order regardless of the order Slack returned them
  const ordered = Object.values(WEEKDAY_TO_DAY).filter(d => days.includes(d));

  if (!availabilityStore.data[channel]) availabilityStore.data[channel] = {};

  if (ordered.length === 7) {
    delete availabilityStore.data[channel][userId];
  } else {
    availabilityStore.data[channel][userId] = { workingDays: ordered };
  }

  if (Object.keys(availabilityStore.data[channel]).length === 0) {
    delete availabilityStore.data[channel];
  }

  availabilityStore.save();
}

// ── Check ─────────────────────────────────────────────────────────────────────

/**
 * Returns why the user is unavailable on the date, or null if available.
 * Leave wins over the recurring reasons because it's the most specific.
 *
 * @param {object} stores                  - { leaveStore, availabilityStore }, usually `bot`
 * @param {string} channel
 * @param {string} userId
 * @param {string} isoDate                 - e.g. '2026-12-11'
 * @param {object} [cfg]                   - Rotation config; omit outside rotations
 * @returns {'leave'|'not_working'|'opted_out'|null}
 *
 * @example
 * getUnavailableReason(bot, 'C1', 'U1', '2026-12-11', { optOutDays: { U1: ['fri'] } })
 * // → 'opted_out'
 */
function getUnavailableReason(stores, channel, userId, isoDate, cfg = null) {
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
function isUserUnavailable(stores, channel, userId, isoDate, cfg = null) {
  return getUnavailableReason(stores, channel, userId, isoDate, cfg) !== null;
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
  setWorkingDays,
  getUnavailableReason,
  isUserUnavailable,
  keepOptOuts,
};
