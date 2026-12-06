// ── Opt-Out Modal Blocks ──────────────────────────────────────────────────────
//
// Block Kit fragment for the rotation edit modal: per member, the weekdays
// they sit out of this rotation (e.g. works Fridays but not Sweep on Fridays).
// Shares the member's @mention row with the "Last accepted" picker so each
// member costs one extra block, not two – modals cap at 100 blocks.
// Also parses the submitted values back into cfg.optOutDays.

const { WEEKDAY_TO_DAY, getOptOutDays } = require('../bot/availabilityHelpers');

// ── Limits ────────────────────────────────────────────────────────────────────

// The edit modal has ~22 fixed blocks plus 3 per member with opt-outs, so 24
// members (94 blocks) stays under Slack's 100-block cap with some headroom.
const MAX_MEMBERS_WITH_OPT_OUTS = 24;

// ── Options ───────────────────────────────────────────────────────────────────

const DAY_OPTIONS = Object.values(WEEKDAY_TO_DAY).map(day => ({
  text: { type: 'plain_text', text: day[0].toUpperCase() + day.slice(1) },
  value: day,
}));

// ── Blocks ────────────────────────────────────────────────────────────────────

/**
 * One member's opt-out picker. Indexed block_id mirrors the lastdate_ blocks
 * so both line up against the members as rendered.
 *
 * @param {object} cfg      - Existing rotation config
 * @param {string} memberId
 * @param {number} index    - Position in cfg.members when rendered
 */
function buildOptOutInput(cfg, memberId, index) {
  const current = getOptOutDays(cfg, memberId);
  return {
    type: 'input',
    block_id: `optout_${index}`,
    optional: true,
    label: { type: 'plain_text', text: 'Sits out on' },
    element: {
      type: 'multi_static_select',
      action_id: `optout_${memberId}`,
      placeholder: { type: 'plain_text', text: 'No days' },
      options: DAY_OPTIONS,
      ...(current.length && { initial_options: DAY_OPTIONS.filter(o => current.includes(o.value)) }),
    },
  };
}

// ── Submission parsing ────────────────────────────────────────────────────────

/**
 * Reads opt-outs for the members that were rendered in the form. Anyone whose
 * picker wasn't in the form (e.g. a brand new rotation) keeps what they had.
 *
 * @param {object}   values      - view.state.values
 * @param {string[]} members     - members as rendered (the old member list)
 * @param {object}   [previous]  - existing cfg.optOutDays
 * @returns {object} e.g. { U1: ['fri'] } – members with no days are omitted
 *
 * @example
 * readOptOutDays({ optout_0: { optout_U1: { selected_options: [{ value: 'fri' }] } } }, ['U1'])
 * // → { U1: ['fri'] }
 */
function readOptOutDays(values, members, previous = {}) {
  const result = { ...(previous || {}) };

  members.forEach((memberId, index) => {
    const field = values[`optout_${index}`]?.[`optout_${memberId}`];
    if (!field) return;

    const days = (field.selected_options || []).map(o => o.value);
    if (days.length) result[memberId] = days;
    else delete result[memberId];
  });

  return result;
}

module.exports = { buildOptOutInput, readOptOutDays, MAX_MEMBERS_WITH_OPT_OUTS };
