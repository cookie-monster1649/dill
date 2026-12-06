// Tests for per-rotation opt-out days in the rotation edit modal: rendering,
// parsing and staying under Slack's block limit.

const { buildOptOutInput, readOptOutDays, MAX_MEMBERS_WITH_OPT_OUTS } = require('../src/utils/optOutModalBlocks');
const { buildNewRotationView } = require('../src/utils/slackHelpers');

// ── Fixtures ──────────────────────────────────────────────────────────────────

const TZ_OPTIONS = [{ text: { type: 'plain_text', text: 'UTC' }, value: 'UTC' }];

function editView(memberCount, extra = {}) {
  const members = Array.from({ length: memberCount }, (_, i) => `U${i}`);
  const cfg = { members, days: ['mon', 'fri'], tz: 'UTC', time: '09:00', speakingOrderEnabled: true, ...extra };
  const schedule = members.map(user => ({ user, lastAcceptedDate: null }));
  return buildNewRotationView('C1', 'Sweep', cfg, TZ_OPTIONS, schedule);
}

const optOutBlocks = view => view.blocks.filter(b => b.block_id?.startsWith('optout_'));

// ── Rendering ─────────────────────────────────────────────────────────────────

describe('buildOptOutInput', () => {
  test('preselects existing opt-outs', () => {
    const block = buildOptOutInput({ optOutDays: { U1: ['fri'] } }, 'U1', 3);
    expect(block.block_id).toBe('optout_3');
    expect(block.element.action_id).toBe('optout_U1');
    expect(block.element.initial_options.map(o => o.value)).toEqual(['fri']);
  });

  test('no initial options when none set', () => {
    expect(buildOptOutInput({}, 'U1', 0).element.initial_options).toBeUndefined();
  });
});

describe('rotation edit modal', () => {
  test('shows a picker under each member', () => {
    const view = editView(2, { optOutDays: { U1: ['fri'] } });
    expect(optOutBlocks(view).map(b => b.block_id)).toEqual(['optout_0', 'optout_1']);
  });

  test('stays within 100 blocks at the opt-out member cap', () => {
    expect(editView(MAX_MEMBERS_WITH_OPT_OUTS).blocks.length).toBeLessThanOrEqual(100);
  });

  test('drops pickers above the cap', () => {
    expect(optOutBlocks(editView(MAX_MEMBERS_WITH_OPT_OUTS + 1))).toHaveLength(0);
  });

  test('new rotations have no pickers', () => {
    const view = buildNewRotationView('C1', '', null, TZ_OPTIONS, null);
    expect(optOutBlocks(view)).toHaveLength(0);
  });
});

// ── Parsing ───────────────────────────────────────────────────────────────────

describe('readOptOutDays', () => {
  const field = days => ({ selected_options: days.map(value => ({ value })) });

  test('reads chosen days and clears emptied ones', () => {
    const values = {
      optout_0: { optout_U1: field(['fri']) },
      optout_1: { optout_U2: field([]) },
    };
    expect(readOptOutDays(values, ['U1', 'U2'], { U2: ['mon'] })).toEqual({ U1: ['fri'] });
  });

  test('keeps existing opt-outs when the picker was not rendered', () => {
    expect(readOptOutDays({}, ['U1'], { U1: ['fri'] })).toEqual({ U1: ['fri'] });
  });
});
