// ── Working Days Handlers ─────────────────────────────────────────────────────
//
// Action and view-submission handlers for the working-days grid on the
// Leave & Working Days tab.
//
//   handleWorkingDaysOpen    – pushes the working-days form (action: working_days_open)
//   handleWorkingDaysSubmit  – saves days and refreshes the tab (view: dill_working_days)

const { getWorkingDays, getUserTimezone, setWorkingDays } = require('../bot/availabilityHelpers');
const { buildWorkingDaysFormView }       = require('../bot/workingDaysModalBuilders');
const { buildLeaveView }                 = require('../bot/leaveModalBuilders');

// ── Open Form ─────────────────────────────────────────────────────────────────

/**
 * Pushes the working-days form. The value says which channel and, when
 * chosen from a row's overflow menu, which person to preselect.
 *
 * Example value: '{"channel":"C123","userId":"U456"}' (row menu)
 *             or '{"channel":"C123"}'                 (footer button)
 */
async function handleWorkingDaysOpen(bot, { ack, action, body, client }) {
  await ack();

  let parsed;
  try {
    // Overflow menus send the chosen option's value; buttons send their own
    parsed = JSON.parse(action.selected_option?.value ?? action.value);
  } catch {
    console.error('[ERROR] working_days_open: could not parse action value', action.value);
    return;
  }

  const { channel, userId = null } = parsed;
  const currentDays = userId ? getWorkingDays(bot.availabilityStore, channel, userId) : null;
  const currentTz   = userId ? getUserTimezone(bot.availabilityStore, channel, userId) : null;
  const view = buildWorkingDaysFormView(channel, userId, currentDays, currentTz, bot.timezoneOptions || []);

  await client.views.push({ trigger_id: body.trigger_id, view });
}

// ── Submit Form ───────────────────────────────────────────────────────────────

/**
 * Saves the chosen days for each selected person, then refreshes the parent
 * tab so the grid reflects the change straight away.
 */
async function handleWorkingDaysSubmit(bot, { ack, view, client }) {
  const values  = view.state.values;
  const channel = view.private_metadata;
  const userIds = values.wd_users?.users_input?.selected_users || [];
  // e.g. ['mon', 'tue', 'wed', 'thu']
  const days    = (values.wd_days?.days_input?.selected_options || []).map(o => o.value);
  // 'keep' → leave as is (undefined), 'rotation' → clear (null), else a zone
  const tzValue = values.wd_tz?.tz_input?.selected_option?.value || 'keep';
  const tz      = tzValue === 'keep' ? undefined : tzValue === 'rotation' ? null : tzValue;

  // ── Validate ──
  if (userIds.length === 0) {
    return ack({ response_action: 'errors', errors: { wd_users: 'Please select at least one team member.' } });
  }
  // Zero working days would silently remove someone from everything; leave
  // or taking them out of the rotation says that more honestly
  if (days.length === 0) {
    return ack({ response_action: 'errors', errors: { wd_days: 'Pick at least one day. For time off, log leave instead.' } });
  }

  await ack();

  for (const userId of userIds) {
    setWorkingDays(bot.availabilityStore, channel, userId, days, tz);
  }

  await bot.createBackup();

  // ── Refresh the parent tab ──
  try {
    await client.views.update({ view_id: view.previous_view_id, view: buildLeaveView(bot, channel) });
  } catch (e) {
    // Non-fatal – the days were saved even if the refresh fails
    console.warn('[WARN] Could not refresh Leave & Working Days after save:', e.message);
  }
}

module.exports = { handleWorkingDaysOpen, handleWorkingDaysSubmit };
