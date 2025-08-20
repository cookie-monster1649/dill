const DillBot = require('./src/app');
const { DateTime } = require('luxon');

describe('Slash Command Handler', () => {
  let bot;
  let ackSpy, postEphemeralSpy, viewsOpenSpy;
  const channel = 'C123';
  const user = 'U123';
  // Fixed current time for deterministic scheduling
  const fixedMillis = DateTime.fromISO('2025-07-22T08:00:00.000Z').toMillis();

  beforeAll(() => {
    // Freeze Date.now()
    jest.spyOn(Date, 'now').mockImplementation(() => fixedMillis);
  });

  afterAll(() => {
    // Restore Date.now()
    Date.now.mockRestore();
  });

  beforeEach(() => {
    // Reload module to clear singleton state
    jest.resetModules();
    const DillBotClass = require('./src/app');
    bot = new DillBotClass();

    // Clear any existing stored data
    if (bot.configStore.clear) bot.configStore.clear(); else bot.configStore.data = {};
    if (bot.queueStore.clear)  bot.queueStore.clear();  else bot.queueStore.data = {};
    if (bot.stateStore.clear)  bot.stateStore.clear();  else bot.stateStore.data = {};

    // Prevent background intervals or scheduled jobs
    if (bot.schedulerService && typeof bot.schedulerService.stopAllJobs === 'function') {
      bot.schedulerService.stopAllJobs();
    }

    // Spies for Slack interactions
    ackSpy = jest.fn();
    postEphemeralSpy = jest.fn();
    viewsOpenSpy = jest.fn();
  });

  afterEach(() => {
    if (bot.schedulerService && typeof bot.schedulerService.stopAllJobs === 'function') {
      bot.schedulerService.stopAllJobs();
    }
  });

  function createMockContext(text, userId = user, channelId = channel) {
    return {
      ack: ackSpy,
      body: { user_id: userId, channel_id: channelId, trigger_id: 'T123' },
      client: {
        chat: { postEphemeral: postEphemeralSpy },
        views: { open: viewsOpenSpy }
      },
      command: { text }
    };
  }



  test('opens view when no subcommand', async () => {
    const ctx = createMockContext('');
    await bot.handleSlashCommand(ctx);

    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(viewsOpenSpy).toHaveBeenCalledTimes(1);
  });

  test('notifies on error', async () => {
    bot.handlePickCommand = jest.fn().mockRejectedValue(new Error('Test error'));
    const ctx = createMockContext('pick test');
    await bot.handleSlashCommand(ctx);

    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(postEphemeralSpy).toHaveBeenCalledTimes(1);
    const { text } = postEphemeralSpy.mock.calls[0][0];
    expect(text).toMatch(/something went wrong/i);
  });
});