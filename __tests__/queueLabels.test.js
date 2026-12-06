// Tests for the queue labels on the Rotations tab: only leave is labelled,
// and it's judged at the rotation's next pick rather than right now.

const { buildRotationsViewBlocks } = require('../src/bot/modalBuilders');

// ── Fixtures ──────────────────────────────────────────────────────────────────

// Mon 7 Dec 2026, 10:40 in Sydney – still Sunday in London
const NOW = new Date('2026-12-06T23:40:00Z');

function memStore(data) {
  return {
    data,
    get: channel => data[channel] || {},
    getItem: (a, b) => data[a]?.[b],
    setItem: (a, b, v) => { data[a] = { ...(data[a] || {}), [b]: v }; },
    save: () => {},
  };
}

// Sweep picks Tue at 06:00 Sydney, so the next pick is Tue 8 Dec
function makeBot({ leave = {}, availability = {} } = {}) {
  const members = ['U1', 'U2', 'U3'];
  return {
    configStore: memStore({ C1: { Sweep: { members, days: ['tue'], time: '06:00', tz: 'Australia/Sydney', frequency: 'weekly' } } }),
    queueStore: memStore({ C1: { Sweep: members.map(user => ({ user, isSkipped: false, lastAcceptedDate: null })) } }),
    leaveStore: memStore(leave),
    availabilityStore: memStore(availability),
    timezoneOptions: [],
  };
}

async function queueText(bot) {
  const blocks = await buildRotationsViewBlocks(bot, 'C1');
  return JSON.stringify(blocks);
}

beforeAll(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});
afterAll(() => jest.useRealTimers());

// ── Labels ────────────────────────────────────────────────────────────────────

describe('queue labels', () => {
  test('no "not working" label for someone whose local day is a weekend right now', async () => {
    const bot = makeBot({
      availability: { C1: { U2: { workingDays: ['mon', 'tue', 'wed', 'thu', 'fri'], tz: 'Europe/London' } } },
    });
    const text = await queueText(bot);
    expect(text).not.toContain('not working');
    expect(text).not.toContain('on leave');
  });

  test('no label for opt-outs either', async () => {
    const bot = makeBot();
    bot.configStore.data.C1.Sweep.optOutDays = { U1: ['tue'] };
    expect(await queueText(bot)).not.toContain('opted out');
  });

  test('"on leave" when leave covers the next pick', async () => {
    const bot = makeBot({ leave: { C1: { U3: [{ startDate: '2026-12-08', endDate: '2026-12-08' }] } } });
    expect(await queueText(bot)).toContain('<@U3> _(on leave)_');
  });

  test('no "on leave" when leave is today but over by the next pick', async () => {
    const bot = makeBot({ leave: { C1: { U3: [{ startDate: '2026-12-07', endDate: '2026-12-07' }] } } });
    expect(await queueText(bot)).not.toContain('on leave');
  });
});
