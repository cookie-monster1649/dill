// Tests for the working-days half of the Leave & Working Days tab: storing
// days, the next-7-days grid and the form submit handler.

const { setWorkingDays, getWorkingDays } = require('../src/bot/availabilityHelpers');
const { buildWeekGridBlocks, buildWorkingDaysFormView, collectChannelPeople } = require('../src/bot/workingDaysModalBuilders');
const { handleWorkingDaysSubmit } = require('../src/handlers/workingDaysHandlers');

// ── Fixtures ──────────────────────────────────────────────────────────────────

function store(data = {}) {
  return { data, save: jest.fn() };
}

function makeBot({ configs = {}, surveys = {}, leave = {}, availability = {} } = {}) {
  return {
    configStore: store(configs),
    surveyStore: store(surveys),
    leaveStore: store(leave),
    availabilityStore: store(availability),
    createBackup: jest.fn(),
  };
}

beforeAll(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-12-07T00:00:00Z')); // Monday
});
afterAll(() => jest.useRealTimers());

// ── setWorkingDays ────────────────────────────────────────────────────────────

describe('setWorkingDays', () => {
  test('stores days in calendar order', () => {
    const s = store();
    setWorkingDays(s, 'C1', 'U1', ['thu', 'mon']);
    expect(getWorkingDays(s, 'C1', 'U1')).toEqual(['mon', 'thu']);
    expect(s.save).toHaveBeenCalled();
  });

  test('all seven days clears the entry back to the default', () => {
    const s = store({ C1: { U1: { workingDays: ['mon'] } } });
    setWorkingDays(s, 'C1', 'U1', ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
    expect(s.data).toEqual({});
  });
});

// ── Grid ──────────────────────────────────────────────────────────────────────

describe('buildWeekGridBlocks', () => {
  test('collects rotation, survey, working-day and leave people once each', () => {
    const bot = makeBot({
      configs: { C1: { Sweep: { members: ['U1', 'U2'], tz: 'UTC' } } },
      surveys: { C1: { Standup: { members: ['U2', 'U3'] } } },
      availability: { C1: { U4: { workingDays: ['mon'] } } },
      leave: { C1: { U5: [{ startDate: '2026-12-08', endDate: '2026-12-08' }] } },
    });
    expect(collectChannelPeople(bot, 'C1')).toEqual(['U1', 'U2', 'U3', 'U4', 'U5']);
  });

  const gridBot = () => makeBot({
    configs: { C1: { Sweep: { members: ['U1'], tz: 'UTC' } } },
    availability: { C1: { U1: { workingDays: ['mon', 'tue', 'wed', 'thu'] } } },
    leave: { C1: { U1: [{ startDate: '2026-12-08', endDate: '2026-12-08' }] } },
  });
  const rowOf = blocks => blocks.find(b => b.accessory?.action_id === 'working_days_open');

  test('shows Mon–Fri of this week on one line', () => {
    const blocks = buildWeekGridBlocks(gridBot(), 'C1');
    expect(blocks[0].text.text).toBe('Week of Mon 7 Dec');
    expect(rowOf(blocks).text.text).toBe(
      '<@U1>   Mon :white_check_mark:  Tue :palm_tree:  Wed :white_check_mark:  Thu :white_check_mark:  Fri :heavy_minus_sign:'
    );
  });

  test('row menu carries the channel and person', () => {
    const option = rowOf(buildWeekGridBlocks(gridBot(), 'C1')).accessory.options[0];
    expect(JSON.parse(option.value)).toEqual({ channel: 'C1', userId: 'U1' });
  });

  test('from Saturday it shows next week', () => {
    jest.setSystemTime(new Date('2026-12-12T12:00:00Z')); // Sat
    expect(buildWeekGridBlocks(gridBot(), 'C1')[0].text.text).toBe('Week of Mon 14 Dec');
    jest.setSystemTime(new Date('2026-12-07T00:00:00Z'));
  });

  // Sydney rotation; 7 Dec is daylight saving there (UTC+11), winter in New York (UTC-5)
  const tzBot = availability => makeBot({
    configs: { C1: { Sweep: { members: ['U1'], tz: 'Australia/Sydney' } } },
    availability: { C1: { U1: availability } },
  });
  const nameOf = blocks => rowOf(blocks).text.text.split('   ')[0];

  test('shows a UTC offset for someone in another timezone', () => {
    expect(nameOf(buildWeekGridBlocks(tzBot({ tz: 'America/New_York' }), 'C1'))).toBe('<@U1> (UTC-5)');
    expect(nameOf(buildWeekGridBlocks(tzBot({ tz: 'Asia/Kolkata' }), 'C1'))).toBe('<@U1> (UTC+5:30)');
  });

  test('no offset without a timezone, or when it matches the rotation\'s', () => {
    expect(nameOf(buildWeekGridBlocks(tzBot({ workingDays: ['mon'] }), 'C1'))).toBe('<@U1>');
    expect(nameOf(buildWeekGridBlocks(tzBot({ tz: 'Australia/Melbourne' }), 'C1'))).toBe('<@U1>');
  });

  test('empty channel shows a hint and still offers Set Working Days', () => {
    const blocks = buildWeekGridBlocks(makeBot(), 'C1');
    expect(JSON.stringify(blocks)).toContain('No one in this channel');
    expect(blocks.at(-1).elements[0].text.text).toBe('Set Working Days');
  });
});

// ── Form ──────────────────────────────────────────────────────────────────────

describe('buildWorkingDaysFormView', () => {
  test('preselects the person and their days', () => {
    const view = buildWorkingDaysFormView('C1', 'U1', ['mon', 'tue']);
    const [users, days] = view.blocks;
    expect(users.element.initial_users).toEqual(['U1']);
    expect(days.element.initial_options.map(o => o.value)).toEqual(['mon', 'tue']);
  });

  test('defaults to every day when none are set', () => {
    const view = buildWorkingDaysFormView('C1');
    expect(view.blocks[0].element.initial_users).toBeUndefined();
    expect(view.blocks[1].element.initial_options).toHaveLength(7);
  });
});

// ── Submit ────────────────────────────────────────────────────────────────────

function submission(users, days) {
  return {
    private_metadata: 'C1',
    previous_view_id: 'V1',
    state: { values: {
      wd_users: { users_input: { selected_users: users } },
      wd_days: { days_input: { selected_options: days.map(value => ({ value })) } },
    } },
  };
}

describe('handleWorkingDaysSubmit', () => {
  test('saves days for each person and refreshes the tab', async () => {
    const bot = makeBot();
    const ack = jest.fn();
    const client = { views: { update: jest.fn() } };

    await handleWorkingDaysSubmit(bot, { ack, view: submission(['U1', 'U2'], ['mon', 'tue']), client });

    expect(ack).toHaveBeenCalledWith();
    expect(bot.availabilityStore.data.C1).toEqual({
      U1: { workingDays: ['mon', 'tue'] },
      U2: { workingDays: ['mon', 'tue'] },
    });
    expect(client.views.update).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'V1' }));
  });

  test('rejects zero days', async () => {
    const bot = makeBot();
    const ack = jest.fn();
    await handleWorkingDaysSubmit(bot, { ack, view: submission(['U1'], []), client: {} });
    expect(ack.mock.calls[0][0].errors).toHaveProperty('wd_days');
    expect(bot.availabilityStore.data).toEqual({});
  });

  test('rejects no people', async () => {
    const ack = jest.fn();
    await handleWorkingDaysSubmit(makeBot(), { ack, view: submission([], ['mon']), client: {} });
    expect(ack.mock.calls[0][0].errors).toHaveProperty('wd_users');
  });
});
