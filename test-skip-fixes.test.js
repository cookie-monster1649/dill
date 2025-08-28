const DillBot = require('./src/app');
const { DateTime } = require('luxon');

describe('Skip Fixes', () => {
  let bot;
  const channel = 'C123';
  const user1 = 'U123';
  const user2 = 'U456';
  const user3 = 'U789';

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
  });

  afterEach(() => {
    if (bot.schedulerService && typeof bot.schedulerService.stopAllJobs === 'function') {
      bot.schedulerService.stopAllJobs();
    }
  });

  test('should not repeat picks when using getNextUser', async () => {
    // Create a rotation with 3 users
    const config = {
      members: [user1, user2, user3],
      days: ['mon'],
      time: '09:00',
      tz: 'UTC',
      frequency: 'weekly',
      startDate: new Date().toISOString()
    };

    bot.configStore.setItem(channel, 'test', config);
    
    // Initialize queue with shuffled users
    const { generateShuffledRotation } = require('./src/utils/rotationHelpers');
    const schedule = generateShuffledRotation([user1, user2, user3]);
    bot.queueStore.setItem(channel, 'test', schedule);

    // First pick should get the first user from the queue
    const turn1 = bot.startPick(channel, 'test');
    const queue1 = bot.queueStore.getItem(channel, 'test');
    expect(queue1.length).toBe(2); // User should be removed from queue

    // Second pick should get the next user
    const turn2 = bot.startPick(channel, 'test');
    const queue2 = bot.queueStore.getItem(channel, 'test');
    expect(queue2.length).toBe(1); // Another user should be removed

    // Third pick should get the last user
    const turn3 = bot.startPick(channel, 'test');
    const queue3 = bot.queueStore.getItem(channel, 'test');
    expect(queue3.length).toBe(0); // Queue should be empty
  });

  test('should handle skip correctly when user is not in queue', async () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      days: ['mon'],
      time: '09:00',
      tz: 'UTC',
      frequency: 'weekly',
      startDate: new Date().toISOString()
    };

    bot.configStore.setItem(channel, 'test', config);
    
    // Initialize queue
    const { generateShuffledRotation } = require('./src/utils/rotationHelpers');
    const schedule = generateShuffledRotation([user1, user2]);
    bot.queueStore.setItem(channel, 'test', schedule);

    // Start a pick (user1 gets removed from queue)
    bot.startPick(channel, 'test');
    let queue = bot.queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(1);
    expect(queue[0].user).toBe(user2);

    // Skip user1 (should add them back to end with skipped status)
    const { handleUserSkip } = require('./src/utils/rotationHelpers');
    const nextTurn = handleUserSkip(bot.queueStore, channel, 'test', user1, config);
    
    queue = bot.queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2);
    expect(queue[0].user).toBe(user2); // user2 should still be first
    expect(queue[1].user).toBe(user1); // user1 should be at end
    expect(queue[1].isSkipped).toBe(true); // user1 should be marked as skipped
    expect(nextTurn.user).toBe(user2); // next turn should be user2
  });

  test('should handle accept correctly when user is not in queue', async () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      days: ['mon'],
      time: '09:00',
      tz: 'UTC',
      frequency: 'weekly',
      startDate: new Date().toISOString()
    };

    bot.configStore.setItem(channel, 'test', config);
    
    // Initialize queue
    const { generateShuffledRotation } = require('./src/utils/rotationHelpers');
    const schedule = generateShuffledRotation([user1, user2]);
    bot.queueStore.setItem(channel, 'test', schedule);

    // Start a pick (user1 gets removed from queue)
    bot.startPick(channel, 'test');
    let queue = bot.queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(1);
    expect(queue[0].user).toBe(user2);

    // Accept user1 (should add them back with updated last accepted date)
    const { reorderAfterAccept } = require('./src/utils/rotationHelpers');
    reorderAfterAccept(bot.queueStore, channel, 'test', user1, config);
    
    queue = bot.queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2);
    expect(queue[0].user).toBe(user2); // user2 should still be first
    expect(queue[1].user).toBe(user1); // user1 should be at end
    expect(queue[1].isSkipped).toBe(false); // user1 should not be skipped
    expect(queue[1].lastAcceptedDate).toBeTruthy(); // user1 should have last accepted date
  });

  test('should reset skip statuses daily', async () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      days: ['mon'],
      time: '09:00',
      tz: 'UTC',
      frequency: 'weekly',
      startDate: new Date().toISOString()
    };

    bot.configStore.setItem(channel, 'test', config);
    
    // Initialize queue with one user skipped
    const schedule = [
      { user: user1, isSkipped: false, lastAcceptedDate: null },
      { user: user2, isSkipped: true, lastAcceptedDate: null }
    ];
    bot.queueStore.setItem(channel, 'test', schedule);

    // Verify initial state
    let queue = bot.queueStore.getItem(channel, 'test');
    expect(queue[1].isSkipped).toBe(true);

    // Run daily reset
    const { resetDailySkips } = require('./src/utils/rotationHelpers');
    resetDailySkips(bot.queueStore, channel, 'test', config);
    
    // Verify skip statuses are reset
    queue = bot.queueStore.getItem(channel, 'test');
    expect(queue[0].isSkipped).toBe(false);
    expect(queue[1].isSkipped).toBe(false);
  });
});
