// ── Working Days Modal Builders ───────────────────────────────────────────────
//
// The working-days half of the Leave & Working Days tab:
//
//   buildWeekGridBlocks(bot, channel)
//     One line per person, one cell per weekday (Mon–Fri) for the current
//     week, showing whether they're available, on leave or not working. People
//     in another timezone get a UTC offset after their name. Each row has a
//     ⋯ menu that opens the working-days form for that person.
//
//   buildWorkingDaysFormView(channel, userId, currentDays, currentTz, timezoneOptions)
//     The form (callback_id: 'dill_working_days') pushed on top of the tab.
//
// Slack modals have no table block, so the grid is a labelled row of emoji per
// person. Rotation opt-outs aren't shown here – they only apply to one
// rotation and live in that rotation's settings.

const { DateTime } = require('luxon');
const { getChannelAvailabilityUsers, getUnavailableReason, getUserTimezone, WEEKDAY_TO_DAY } = require('./availabilityHelpers');

// Modals cap at 100 blocks; leave room for the tab row, leave log and buttons
const MAX_GRID_ROWS = 40;

const CELL_EMOJI = {
  available:   ':white_check_mark:',
  leave:       ':palm_tree:',
  not_working: ':heavy_minus_sign:',
};

// Special timezone choices alongside the real zones. 'keep' only appears when
// setting several people at once, so their existing zones aren't overwritten.
const TZ_ROTATION = { text: { type: 'plain_text', text: 'Same as each rotation' }, value: 'rotation' };
const TZ_KEEP     = { text: { type: 'plain_text', text: 'Keep each person\'s current timezone' }, value: 'keep' };

const DAY_OPTIONS = Object.values(WEEKDAY_TO_DAY).map(day => ({
  text: { type: 'plain_text', text: day[0].toUpperCase() + day.slice(1) },
  value: day,
}));

// ── People ────────────────────────────────────────────────────────────────────

/**
 * Everyone worth showing in the grid: rotation and survey members, plus anyone
 * with working days or leave set. Rotation members come first, in their
 * existing order, so the list feels familiar.
 *
 * @returns {string[]} e.g. ['U1', 'U2', 'U3']
 */
function collectChannelPeople(bot, channel) {
  const people = new Set();

  for (const cfg of Object.values(bot.configStore?.data?.[channel] || {})) {
    if (Array.isArray(cfg?.members)) cfg.members.forEach(u => people.add(u));
  }
  for (const survey of Object.values(bot.surveyStore?.data?.[channel] || {})) {
    if (Array.isArray(survey?.members)) survey.members.forEach(u => people.add(u));
  }
  getChannelAvailabilityUsers(bot.availabilityStore, channel).forEach(u => people.add(u));
  Object.keys(bot.leaveStore?.data?.[channel] || {}).forEach(u => people.add(u));

  return [...people];
}

/**
 * The timezone used to decide what "today" is. Leave and working days are
 * plain dates, so the first rotation's timezone is a sensible anchor.
 */
function channelTimezone(bot, channel) {
  const configs = Object.values(bot.configStore?.data?.[channel] || {});
  return configs.find(cfg => cfg?.tz)?.tz || 'UTC';
}

// ── Week Grid ─────────────────────────────────────────────────────────────────

/**
 * The Mon–Fri of the week to show: this week, or next week from Saturday on,
 * since a finished week isn't useful to plan around.
 *
 * @param {DateTime} today
 * @returns {DateTime[]} e.g. [Mon 7 Dec, Tue 8 Dec, … Fri 11 Dec]
 */
function weekdaysToShow(today) {
  const monday = today.weekday >= 6
    ? today.plus({ weeks: 1 }).startOf('week')
    : today.startOf('week'); // luxon weeks start on Monday
  return Array.from({ length: 5 }, (_, i) => monday.plus({ days: i }));
}

/**
 * Builds one person's row of cells for the given days.
 *
 * @example
 * // → 'Mon :white_check_mark:  Tue :palm_tree:  Wed :heavy_minus_sign:  …'
 */
function buildWeekRow(bot, channel, userId, days) {
  return days.map(day => {
    const reason = getUnavailableReason(bot, channel, userId, day.toISODate());
    return `${day.toFormat('ccc')} ${CELL_EMOJI[reason || 'available']}`;
  }).join('  ');
}

/**
 * A short UTC offset for someone whose timezone differs from the channel's,
 * so it's obvious their days are judged on their own clock. Compares offsets
 * rather than zone names, so Melbourne next to a Sydney rotation shows nothing.
 *
 * @example
 * // Kim in New York, Sydney rotation → ' (UTC-5)'
 * // Someone in Mumbai              → ' (UTC+5:30)'
 * // No timezone, or same offset    → ''
 */
function offsetSuffix(bot, channel, userId, today) {
  const tz = getUserTimezone(bot.availabilityStore, channel, userId);
  if (!tz) return '';

  const theirs = DateTime.now().setZone(tz);
  if (!theirs.isValid || theirs.offset === today.offset) return '';

  // Luxon's 'Z' is the narrowest offset form, e.g. '-5' or '+5:30'
  return ` (UTC${theirs.toFormat('Z')})`;
}

/**
 * Returns the blocks for the working-days grid section of the tab.
 *
 * @param {object} bot
 * @param {string} channel
 * @returns {object[]} Slack blocks
 */
function buildWeekGridBlocks(bot, channel) {
  const today  = DateTime.now().setZone(channelTimezone(bot, channel)).startOf('day');
  const days   = weekdaysToShow(today);
  const people = collectChannelPeople(bot, channel);

  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: `Week of ${days[0].toFormat('ccc d LLL')}` } },
    {
      type: 'context',
      elements: [{
        type: 'mrkdwn',
        text: `${CELL_EMOJI.available} working · ${CELL_EMOJI.leave} on leave · ${CELL_EMOJI.not_working} not working\n`
          + '_People who aren\'t working are skipped for picks and surveys, just like leave._',
      }],
    },
  ];

  if (people.length === 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_No one in this channel\'s rotations or surveys yet._' } });
  }

  for (const userId of people.slice(0, MAX_GRID_ROWS)) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `<@${userId}>${offsetSuffix(bot, channel, userId, today)}   ${buildWeekRow(bot, channel, userId, days)}` },
      // An overflow menu is far narrower than a button, which leaves room for
      // the whole week on one line
      accessory: {
        type: 'overflow',
        action_id: 'working_days_open',
        options: [{
          text: { type: 'plain_text', text: 'Edit working days' },
          value: JSON.stringify({ channel, userId }),
        }],
      },
    });
  }

  if (people.length > MAX_GRID_ROWS) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `_…and ${people.length - MAX_GRID_ROWS} more. Use Set Working Days to edit anyone._` }],
    });
  }

  blocks.push({
    type: 'actions',
    elements: [{
      type: 'button',
      text: { type: 'plain_text', text: 'Set Working Days' },
      action_id: 'working_days_open',
      value: JSON.stringify({ channel }),
    }],
  });

  return blocks;
}

// ── Working Days Form ─────────────────────────────────────────────────────────

/**
 * The form for setting working days. Opened from a row it starts with that
 * person and their current days; opened from the footer button it starts empty
 * so several people can be set at once.
 *
 * @param {string}        channel
 * @param {string|null}   userId          - preselected person, if any
 * @param {string[]|null} currentDays     - their current days; null = every day
 * @param {string|null}   currentTz       - their timezone; null = same as rotation
 * @param {object[]}      timezoneOptions - from generateTimezoneOptions()
 * @returns {object} Slack view payload
 */
function buildWorkingDaysFormView(channel, userId = null, currentDays = null, currentTz = null, timezoneOptions = []) {
  const selected = currentDays || Object.values(WEEKDAY_TO_DAY);

  // e.g. [Same as each rotation, (UTC-12:00) Baker Island, …] – plus "Keep"
  // first when no single person is being edited
  const tzOptions = [...(userId ? [] : [TZ_KEEP]), TZ_ROTATION, ...timezoneOptions];
  const initialTz = userId
    ? tzOptions.find(o => o.value === currentTz) || TZ_ROTATION
    : TZ_KEEP;

  return {
    type: 'modal',
    callback_id: 'dill_working_days',
    private_metadata: channel,
    title: { type: 'plain_text', text: 'Working Days' },
    submit: { type: 'plain_text', text: 'Save' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: 'wd_users',
        label: { type: 'plain_text', text: 'Who?' },
        element: {
          type: 'multi_users_select',
          action_id: 'users_input',
          placeholder: { type: 'plain_text', text: 'Select team members' },
          ...(userId ? { initial_users: [userId] } : {}),
        },
      },
      {
        type: 'input',
        block_id: 'wd_days',
        label: { type: 'plain_text', text: 'Days they work' },
        element: {
          type: 'checkboxes',
          action_id: 'days_input',
          options: DAY_OPTIONS,
          initial_options: DAY_OPTIONS.filter(o => selected.includes(o.value)),
        },
      },
      {
        type: 'input',
        block_id: 'wd_tz',
        label: { type: 'plain_text', text: 'Their timezone' },
        hint: { type: 'plain_text', text: 'Decides which of their days a pick lands on, e.g. a Tuesday morning Sydney pick is still Monday in London.' },
        element: {
          type: 'static_select',
          action_id: 'tz_input',
          options: tzOptions,
          initial_option: initialTz,
        },
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '_Applies to this channel only. For one-off time off, log leave instead._' }],
      },
    ],
  };
}

module.exports = { buildWeekGridBlocks, buildWorkingDaysFormView, collectChannelPeople };
