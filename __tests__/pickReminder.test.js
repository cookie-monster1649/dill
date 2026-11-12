// Tests for the not-accepted pick reminder: modal parsing/validation and the
// send logic (only nudges while the pick message still has its buttons).

const {
  readPickReminderFields,
  validatePickReminder,
  buildPickReminderBlocks,
} = require('../src/utils/pickReminderModalBlocks');
const { recordPickPosted, sendPickReminder } = require('../src/bot/pickReminder');
const { buildPickBlocks } = require('../src/utils/slackHelpers');
const { getIsoDateTz } = require('../src/utils/dateHelpers');

// ── Modal ─────────────────────────────────────────────────────────────────────

describe('readPickReminderFields', () => {
  test('reads enabled + time', () => {
    const values = {
      pick_reminder_block: { pick_reminder_toggle: { selected_options: [{ value: 'enabled' }] } },
      pick_reminder_time: { pick_reminder_time_input: { selected_time: '14:00' } },
    };
    expect(readPickReminderFields(values)).toEqual({ reminderEnabled: true, reminderTime: '14:00' });
  });

  test('defaults to off with no time', () => {
    expect(readPickReminderFields({})).toEqual({ reminderEnabled: false, reminderTime: null });
  });
});

describe('validatePickReminder', () => {
  test('passes when disabled', () => {
    expect(validatePickReminder({ reminderEnabled: false, reminderTime: '08:00' }, '10:00')).toBeNull();
  });
  test('requires a time when enabled', () => {
    expect(validatePickReminder({ reminderEnabled: true, reminderTime: null }, '10:00')).toHaveProperty('pick_reminder_time');
  });
  test('rejects a time at or before the pick', () => {
    expect(validatePickReminder({ reminderEnabled: true, reminderTime: '10:00' }, '10:00')).toHaveProperty('pick_reminder_time');
  });
  test('accepts a later time', () => {
    expect(validatePickReminder({ reminderEnabled: true, reminderTime: '14:30' }, '10:00')).toBeNull();
  });
});

test('blocks pre-fill saved settings', () => {
  const [, checkbox, time] = buildPickReminderBlocks({ reminderEnabled: true, reminderTime: '15:00' });
  expect(checkbox.element.initial_options).toHaveLength(1);
  expect(time.element.initial_time).toBe('15:00');
});

// ── Sending ───────────────────────────────────────────────────────────────────

function fakeBot(messageBlocks) {
  const events = {};
  const posted = [];
  return {
    posted,
    configStore: { getItem: () => ({ tz: 'UTC', reminderEnabled: true, reminderTime: '14:00' }) },
    analyticsService: {
      analyticsStore: { getItem: (_, day) => events[day] },
      trackEvent: (type, data, day) => { (events[day] ||= []).push({ type, data }); },
    },
    app: { client: {
      conversations: { history: async ({ latest }) => ({ messages: [{ ts: latest, blocks: messageBlocks }] }) },
      chat: { postMessage: async (args) => { posted.push(args); return { ok: true }; } },
    } },
  };
}

const today = () => getIsoDateTz(new Date(), 'UTC');

test('reminds the currently picked person in the thread', async () => {
  const bot = fakeBot(buildPickBlocks('Standup', 'U2', 'UTC'));
  recordPickPosted(bot, 'C1', 'Standup', '111.1', today());
  await sendPickReminder(bot, 'C1', 'Standup');
  expect(bot.posted).toHaveLength(1);
  expect(bot.posted[0]).toMatchObject({ channel: 'C1', thread_ts: '111.1' });
  expect(bot.posted[0].text).toContain('<@U2>');
});

test('stays quiet once accepted', async () => {
  const accepted = [{ type: 'section', text: { type: 'mrkdwn', text: '*Standup*: <@U2>\n*Status*: Accepted ✅' } }];
  const bot = fakeBot(accepted);
  recordPickPosted(bot, 'C1', 'Standup', '111.1', today());
  await sendPickReminder(bot, 'C1', 'Standup');
  expect(bot.posted).toHaveLength(0);
});

test('stays quiet when nothing was posted today', async () => {
  const bot = fakeBot(buildPickBlocks('Standup', 'U2', 'UTC'));
  await sendPickReminder(bot, 'C1', 'Standup');
  expect(bot.posted).toHaveLength(0);
});
