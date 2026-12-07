// Tests for the Rotations tab queue: availability shows up only in the
// estimated dates, never as labels next to names.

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

// ── Helpers ───────────────────────────────────────────────────────────────────

// Pulls '<@U1>' → 'Tue 8 December' rows out of the rendered blocks
async function queueRows(bot) {
  const blocks = await buildRotationsViewBlocks(bot, 'C1');
  const rows = {};
  for (const b of blocks) {
    for (let i = 0; b.fields && i < b.fields.length; i += 2) {
      const match = b.fields[i].text.match(/^\d+\. (.*)$/);
      if (match) rows[match[1]] = b.fields[i + 1].text;
    }
  }
  return rows;
}

// ── Queue ─────────────────────────────────────────────────────────────────────

describe('queue', () => {
  test('never labels availability, whatever the reason', async () => {
    const bot = makeBot({
      leave: { C1: { U3: [{ startDate: '2026-12-01', endDate: '2027-12-31' }] } },
      availability: { C1: { U2: { workingDays: ['mon', 'tue', 'wed', 'thu', 'fri'], tz: 'Europe/London' } } },
    });
    bot.configStore.data.C1.Sweep.optOutDays = { U1: ['tue'] };
    expect(await queueText(bot)).not.toMatch(/not working|on leave|opted out/);
  });

  test('leave moves the estimated date instead of adding a label', async () => {
    const bot = makeBot({ leave: { C1: { U1: [{ startDate: '2026-12-08', endDate: '2026-12-08' }] } } });
    const rows = await queueRows(bot);
    expect(rows['<@U2>']).toBe('Tue 8 December');
    expect(rows['<@U1>']).not.toBe('Tue 8 December');
  });

  test('someone who can never be picked shows no date and no label', async () => {
    const bot = makeBot({ availability: { C1: { U2: { workingDays: ['mon', 'wed'] } } } });
    const rows = await queueRows(bot);
    expect(rows['<@U2>']).toBe('—');
  });

  test('"(skipped)" is still shown – it is queue state, not availability', async () => {
    const bot = makeBot();
    bot.queueStore.data.C1.Sweep[0].isSkipped = true;
    expect(await queueText(bot)).toContain('<@U1> _(skipped)_');
  });
});
