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
    if (bot.timeoutService && bot.timeoutService.timeoutInterval) {
      clearInterval(bot.timeoutService.timeoutInterval);
      bot.timeoutService.timeoutInterval = null;
    }
    if (bot.schedulerService && typeof bot.schedulerService.stopAllJobs === 'function') {
      bot.schedulerService.stopAllJobs();
    }

    // Spies for Slack interactions
    ackSpy = jest.fn();
    postEphemeralSpy = jest.fn();
    viewsOpenSpy = jest.fn();
  });

  afterEach(() => {
    if (bot.timeoutService && typeof bot.timeoutService.stopTimeoutReaper === 'function') {
      bot.timeoutService.stopTimeoutReaper();
    }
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

  test('/dill me returns correct upcoming duties', async () => {
    // Setup rotation config and queue
    bot.configStore.setItem(channel, 'Test Rotation', {
      members: [user],
      days: ['mon', 'wed', 'fri'],
      time: '09:00',
      tz: 'Etc/GMT+0',
      frequency: 'weekly',
      startDate: '2025-07-21T00:00:00.000Z'
    });
    bot.queueStore.setItem(channel, 'Test Rotation', [
      [{ user, isDeferred: false }],
      [{ user, isDeferred: false }],
      [{ user, isDeferred: false }]
    ]);

    const ctx = createMockContext('me');
    await bot.handleSlashCommand(ctx);

    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(postEphemeralSpy).toHaveBeenCalledTimes(1);
    const { text: message } = postEphemeralSpy.mock.calls[0][0];

    expect(message).toMatch(/upcoming rotation duties/i);
    // Next pick is Wed Jul 23 2025
    expect(message).toMatch(/Wed Jul 23 2025/);
  });

  test('opens view when no subcommand', async () => {
    const ctx = createMockContext('');
    await bot.handleSlashCommand(ctx);

    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(viewsOpenSpy).toHaveBeenCalledTimes(1);
  });

  test('notifies on error', async () => {
    bot.handleMeCommand = jest.fn().mockRejectedValue(new Error('Test error'));
    const ctx = createMockContext('me');
    await bot.handleSlashCommand(ctx);

    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(postEphemeralSpy).toHaveBeenCalledTimes(1);
    const { text } = postEphemeralSpy.mock.calls[0][0];
    expect(text).toMatch(/something went wrong/i);
  });
});