// Tests for per-person timezones: which calendar day a pick lands on for
// someone, storing the zone, and the form that sets it.

const { DateTime } = require('luxon');
const { getUnavailableReason, setWorkingDays, getUserTimezone } = require('../src/bot/availabilityHelpers');
const { buildWorkingDaysFormView } = require('../src/bot/workingDaysModalBuilders');
const { handleWorkingDaysSubmit } = require('../src/handlers/workingDaysHandlers');

// ── Fixtures ──────────────────────────────────────────────────────────────────

function store(data = {}) {
  return { data, save: jest.fn() };
}

// Tue 8 Dec 2026, 06:00 in Sydney = Mon 7 Dec, 19:00 in London
const SYDNEY_TUE_6AM = DateTime.fromISO('2026-12-08T06:00', { zone: 'Australia/Sydney' });

const TZ_OPTIONS = [{ text: { type: 'plain_text', text: '(UTC+00:00) London' }, value: 'Europe/London' }];

// ── Which day counts ──────────────────────────────────────────────────────────

describe('getUnavailableReason with a moment', () => {
  test('uses the person\'s timezone when set', () => {
    const stores = {
      leaveStore: store(),
      availabilityStore: store({ C1: { U1: { workingDays: ['tue', 'wed', 'thu', 'fri'], tz: 'Europe/London' } } }),
    };
    // Tuesday in Sydney, but Monday – a non-working day – in London
    expect(getUnavailableReason(stores, 'C1', 'U1', SYDNEY_TUE_6AM)).toBe('not_working');
  });

  test('falls back to the moment\'s own zone (the rotation\'s)', () => {
    const stores = {
      leaveStore: store(),
      availabilityStore: store({ C1: { U1: { workingDays: ['tue', 'wed', 'thu', 'fri'] } } }),
    };
    expect(getUnavailableReason(stores, 'C1', 'U1', SYDNEY_TUE_6AM)).toBeNull();
  });

  test('leave is matched against the person\'s local date', () => {
    const stores = {
      leaveStore: store({ C1: { U1: [{ startDate: '2026-12-07', endDate: '2026-12-07' }] } }),
      availabilityStore: store({ C1: { U1: { tz: 'Europe/London' } } }),
    };
    expect(getUnavailableReason(stores, 'C1', 'U1', SYDNEY_TUE_6AM)).toBe('leave');
  });

  test('plain dates are used as-is', () => {
    const stores = { leaveStore: store(), availabilityStore: store({ C1: { U1: { workingDays: ['mon'], tz: 'Europe/London' } } }) };
    expect(getUnavailableReason(stores, 'C1', 'U1', '2026-12-07')).toBeNull();
  });
});

// ── Storage ───────────────────────────────────────────────────────────────────

describe('setWorkingDays with a timezone', () => {
  const ALL = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

  test('keeps the timezone when days go back to every day', () => {
    const s = store({ C1: { U1: { workingDays: ['mon'], tz: 'Europe/London' } } });
    setWorkingDays(s, 'C1', 'U1', ALL);
    expect(s.data.C1.U1).toEqual({ tz: 'Europe/London' });
  });

  test('null clears the timezone; undefined leaves it alone', () => {
    const s = store({ C1: { U1: { workingDays: ['mon'], tz: 'Europe/London' } } });
    setWorkingDays(s, 'C1', 'U1', ['mon']);
    expect(getUserTimezone(s, 'C1', 'U1')).toBe('Europe/London');
    setWorkingDays(s, 'C1', 'U1', ALL, null);
    expect(s.data).toEqual({});
  });
});

// ── Form ──────────────────────────────────────────────────────────────────────

describe('working days form timezone', () => {
  const tzBlock = view => view.blocks.find(b => b.block_id === 'wd_tz');

  test('editing one person preselects their zone', () => {
    const view = buildWorkingDaysFormView('C1', 'U1', null, 'Europe/London', TZ_OPTIONS);
    expect(tzBlock(view).element.initial_option.value).toBe('Europe/London');
  });

  test('editing one person with no zone preselects "same as rotation"', () => {
    const view = buildWorkingDaysFormView('C1', 'U1', null, null, TZ_OPTIONS);
    expect(tzBlock(view).element.initial_option.value).toBe('rotation');
  });

  test('setting several people defaults to keeping their zones', () => {
    const view = buildWorkingDaysFormView('C1', null, null, null, TZ_OPTIONS);
    expect(tzBlock(view).element.initial_option.value).toBe('keep');
  });
});

describe('handleWorkingDaysSubmit timezone', () => {
  function submit(bot, tzValue) {
    const view = {
      private_metadata: 'C1',
      previous_view_id: 'V1',
      state: { values: {
        wd_users: { users_input: { selected_users: ['U1'] } },
        wd_days: { days_input: { selected_options: [{ value: 'mon' }] } },
        wd_tz: { tz_input: { selected_option: { value: tzValue } } },
      } },
    };
    return handleWorkingDaysSubmit(bot, { ack: jest.fn(), view, client: { views: { update: jest.fn() } } });
  }

  const makeBot = data => ({
    availabilityStore: store(data), leaveStore: store(), configStore: store(), surveyStore: store(),
    createBackup: jest.fn(),
  });

  test('saves a chosen zone', async () => {
    const bot = makeBot({});
    await submit(bot, 'Europe/London');
    expect(bot.availabilityStore.data.C1.U1).toEqual({ workingDays: ['mon'], tz: 'Europe/London' });
  });

  test('"keep" leaves the existing zone', async () => {
    const bot = makeBot({ C1: { U1: { tz: 'Asia/Tokyo' } } });
    await submit(bot, 'keep');
    expect(bot.availabilityStore.data.C1.U1.tz).toBe('Asia/Tokyo');
  });

  test('"rotation" clears it', async () => {
    const bot = makeBot({ C1: { U1: { tz: 'Asia/Tokyo' } } });
    await submit(bot, 'rotation');
    expect(bot.availabilityStore.data.C1.U1).toEqual({ workingDays: ['mon'] });
  });
});
