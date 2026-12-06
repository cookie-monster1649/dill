// Tests for the combined availability check: leave, working days and
// per-rotation opt-outs, plus how the pick estimate respects them.

const {
  getUnavailableReason,
  isUserUnavailable,
  keepOptOuts,
} = require('../src/bot/availabilityHelpers');
const { estimateNextPickDates } = require('../src/utils/rotationHelpers');

// 2026-12-11 is a Friday, 2026-12-14 a Monday
const FRI = '2026-12-11';
const MON = '2026-12-14';

function storesWith({ leave = {}, availability = {} } = {}) {
  return { leaveStore: { data: leave }, availabilityStore: { data: availability } };
}

// ── getUnavailableReason ──────────────────────────────────────────────────────

describe('getUnavailableReason', () => {
  test('available by default when nothing is set', () => {
    expect(getUnavailableReason(storesWith(), 'C1', 'U1', FRI)).toBeNull();
  });

  test('tolerates a bot with no availability store (older setups)', () => {
    expect(getUnavailableReason({ leaveStore: { data: {} } }, 'C1', 'U1', FRI)).toBeNull();
  });

  test('leave', () => {
    const stores = storesWith({ leave: { C1: { U1: [{ startDate: FRI, endDate: FRI }] } } });
    expect(getUnavailableReason(stores, 'C1', 'U1', FRI)).toBe('leave');
  });

  test('non-working day', () => {
    const stores = storesWith({ availability: { C1: { U1: { workingDays: ['mon', 'tue', 'wed', 'thu'] } } } });
    expect(getUnavailableReason(stores, 'C1', 'U1', FRI)).toBe('not_working');
    expect(getUnavailableReason(stores, 'C1', 'U1', MON)).toBeNull();
  });

  test('working days are per channel', () => {
    const stores = storesWith({ availability: { C2: { U1: { workingDays: ['mon'] } } } });
    expect(getUnavailableReason(stores, 'C1', 'U1', FRI)).toBeNull();
  });

  test('opt-out applies only to the rotation that holds it', () => {
    const sweep = { optOutDays: { U1: ['fri'] } };
    expect(getUnavailableReason(storesWith(), 'C1', 'U1', FRI, sweep)).toBe('opted_out');
    expect(getUnavailableReason(storesWith(), 'C1', 'U1', FRI, {})).toBeNull();
    expect(getUnavailableReason(storesWith(), 'C1', 'U1', FRI)).toBeNull();
    expect(getUnavailableReason(storesWith(), 'C1', 'U1', MON, sweep)).toBeNull();
  });

  test('leave wins over recurring reasons', () => {
    const stores = storesWith({
      leave: { C1: { U1: [{ startDate: FRI, endDate: FRI }] } },
      availability: { C1: { U1: { workingDays: ['mon'] } } },
    });
    expect(getUnavailableReason(stores, 'C1', 'U1', FRI, { optOutDays: { U1: ['fri'] } })).toBe('leave');
  });

  test('isUserUnavailable mirrors the reason', () => {
    const stores = storesWith({ availability: { C1: { U1: { workingDays: ['mon'] } } } });
    expect(isUserUnavailable(stores, 'C1', 'U1', FRI)).toBe(true);
    expect(isUserUnavailable(stores, 'C1', 'U1', MON)).toBe(false);
  });
});

// ── keepOptOuts ───────────────────────────────────────────────────────────────

describe('keepOptOuts', () => {
  test('drops removed members and empty entries', () => {
    expect(keepOptOuts({ U1: ['fri'], U2: ['mon'], U3: [] }, ['U1', 'U3'])).toEqual({ U1: ['fri'] });
  });
  test('returns undefined when nothing is left', () => {
    expect(keepOptOuts({ U2: ['mon'] }, ['U1'])).toBeUndefined();
    expect(keepOptOuts(undefined, ['U1'])).toBeUndefined();
  });
});

// ── estimateNextPickDates ─────────────────────────────────────────────────────

describe('estimateNextPickDates with availability', () => {
  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-10T00:00:00Z')); // Thu
  });
  afterAll(() => jest.useRealTimers());

  const schedule = [
    { user: 'U1', lastAcceptedDate: null, isSkipped: false },
    { user: 'U2', lastAcceptedDate: null, isSkipped: false },
  ];

  test('an opted-out member yields their Friday slot', () => {
    const cfg = { days: ['fri'], time: '09:00', tz: 'UTC', frequency: 'weekly', optOutDays: { U1: ['fri'] } };
    const result = estimateNextPickDates(schedule, cfg, storesWith(), 'C1', 2);
    // U1 can never do Fridays, so only U2 ever gets picked
    expect(result.get('U2')).toBe(FRI);
    expect(result.has('U1')).toBe(false);
  });

  test('a non-working day is skipped the same way', () => {
    const cfg = { days: ['fri', 'mon'], time: '09:00', tz: 'UTC', frequency: 'weekly' };
    const stores = storesWith({ availability: { C1: { U1: { workingDays: ['mon'] } } } });
    const result = estimateNextPickDates(schedule, cfg, stores, 'C1', 2);
    expect(result.get('U2')).toBe(FRI);
    expect(result.get('U1')).toBe(MON);
  });
});
