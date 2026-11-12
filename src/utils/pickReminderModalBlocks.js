// ── Pick Reminder Modal Blocks ────────────────────────────────────────────────
//
// Block Kit fragments for the rotation edit modal: an opt-in reminder that
// nudges the picked person in the pick's thread if they haven't accepted by a
// set time on the pick day. Also parses and validates the submitted values.

// ── Options ───────────────────────────────────────────────────────────────────

const REMINDER_OPTION = {
  text: { type: 'plain_text', text: 'Remind if not accepted' },
  description: { type: 'plain_text', text: 'Pings the picked person in the pick thread at the time below.' },
  value: 'enabled',
};

// ── Blocks ────────────────────────────────────────────────────────────────────

/**
 * Checkbox plus time. Both are always shown (no dispatch_action) because a
 * Slack timepicker can't be cleared once set – the checkbox is the off switch.
 */
function buildPickReminderBlocks(existingConfig) {
  const cfg = existingConfig || {};
  return [
    { type: 'divider' },
    {
      type: 'input',
      block_id: 'pick_reminder_block',
      optional: true,
      label: { type: 'plain_text', text: 'Reminder' },
      element: {
        type: 'checkboxes',
        action_id: 'pick_reminder_toggle',
        options: [REMINDER_OPTION],
        ...(cfg.reminderEnabled && { initial_options: [REMINDER_OPTION] }),
      },
    },
    {
      type: 'input',
      block_id: 'pick_reminder_time',
      optional: true,
      label: { type: 'plain_text', text: 'Remind at' },
      hint: { type: 'plain_text', text: 'Same day as the pick, in the rotation timezone. Must be after the pick time.' },
      element: {
        type: 'timepicker',
        action_id: 'pick_reminder_time_input',
        placeholder: { type: 'plain_text', text: 'Select time' },
        ...(cfg.reminderTime && { initial_time: cfg.reminderTime }),
      },
    },
  ];
}

// ── Submission parsing ────────────────────────────────────────────────────────

/**
 * Reads reminder fields from a modal submission. The time is kept even when
 * disabled so re-enabling later restores it.
 *
 * @example
 * readPickReminderFields(view.state.values)
 * // → { reminderEnabled: true, reminderTime: '14:00' }
 * // → { reminderEnabled: false, reminderTime: null }
 */
function readPickReminderFields(values) {
  const selected = values.pick_reminder_block?.pick_reminder_toggle?.selected_options || [];
  return {
    reminderEnabled: selected.length > 0,
    reminderTime: values.pick_reminder_time?.pick_reminder_time_input?.selected_time || null,
  };
}

/**
 * Returns a { block_id: message } errors object, or null when valid.
 * 'HH:MM' strings compare correctly as text, so no parsing is needed.
 *
 * @example
 * validatePickReminder({ reminderEnabled: true, reminderTime: '09:00' }, '10:00')
 * // → { pick_reminder_time: 'Reminder must be after the pick time (10:00).' }
 */
function validatePickReminder(fields, pickTime) {
  if (!fields.reminderEnabled) return null;
  if (!fields.reminderTime) {
    return { pick_reminder_time: 'Choose a reminder time, or untick the reminder.' };
  }
  if (pickTime && fields.reminderTime <= pickTime) {
    return { pick_reminder_time: `Reminder must be after the pick time (${pickTime}).` };
  }
  return null;
}

module.exports = { buildPickReminderBlocks, readPickReminderFields, validatePickReminder };
