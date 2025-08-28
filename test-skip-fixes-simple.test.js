const { 
  getNextUser, 
  handleUserSkip, 
  reorderAfterAccept, 
  resetDailySkips,
  generateShuffledRotation,
  getRotationSchedule,
  peekNextUser
} = require('./src/utils/rotationHelpers');

const NestedStore = require('./src/stores/NestedStore');

describe('Skip Fixes - Core Logic', () => {
  let queueStore;
  const channel = 'C123';
  const user1 = 'U123';
  const user2 = 'U456';
  const user3 = 'U789';

  beforeEach(() => {
    // Create a fresh queue store for each test
    queueStore = new NestedStore('test-rotations.json');
    queueStore.data = {};
  });

  afterEach(() => {
    // Clean up test file
    try {
      require('fs').unlinkSync('test-rotations.json');
    } catch (e) {
      // File doesn't exist, that's fine
    }
  });

  test('should not remove users from queue when pick is made', () => {
    // Create a rotation with 3 users
    const config = {
      members: [user1, user2, user3],
      tz: 'UTC'
    };

    // Initialize queue with shuffled users
    const schedule = generateShuffledRotation([user1, user2, user3]);
    queueStore.setItem(channel, 'test', schedule);

    // Peek at the first user (should not remove them from queue)
    const turn1 = peekNextUser(queueStore, channel, 'test', config);
    const queue1 = queueStore.getItem(channel, 'test');
    expect(queue1.length).toBe(3); // User should remain in queue

    // Peek at the first user again (should be the same user)
    const turn2 = peekNextUser(queueStore, channel, 'test', config);
    const queue2 = queueStore.getItem(channel, 'test');
    expect(queue2.length).toBe(3); // User should still be in queue
    expect(turn1.user).toBe(turn2.user); // Should be the same user
  });

  test('should update lastAcceptedDate and reorder queue when user accepts', () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      tz: 'UTC'
    };

    // Initialize queue
    const schedule = generateShuffledRotation([user1, user2]);
    queueStore.setItem(channel, 'test', schedule);

    // Peek at the first user
    const peekTurn = peekNextUser(queueStore, channel, 'test', config);
    let queue = queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2); // User should still be in queue

    // Accept the pick (should update lastAcceptedDate and reorder queue)
    reorderAfterAccept(queueStore, channel, 'test', peekTurn.user, config);
    queue = queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2); // User should still be in queue

    // Find the accepted user in the queue
    const acceptedUserTurn = queue.find(turn => turn.user === peekTurn.user);
    expect(acceptedUserTurn).toBeTruthy();
    expect(acceptedUserTurn.isSkipped).toBe(false);
    expect(acceptedUserTurn.lastAcceptedDate).toBeTruthy();
    
    // The accepted user should be at the end of the queue (since they just accepted)
    expect(queue[queue.length - 1].user).toBe(peekTurn.user);
  });

  test('should move user to end of queue when they skip', () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      tz: 'UTC'
    };

    // Initialize queue
    const schedule = generateShuffledRotation([user1, user2]);
    queueStore.setItem(channel, 'test', schedule);

    // Peek at the first user
    const peekTurn = peekNextUser(queueStore, channel, 'test', config);
    let queue = queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2); // User should still be in queue

    // Skip the pick (should move user to end with skipped status)
    const nextTurn = handleUserSkip(queueStore, channel, 'test', peekTurn.user, config);
    queue = queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2); // User should still be in queue

    // Find the skipped user in the queue
    const skippedUserTurn = queue.find(turn => turn.user === peekTurn.user);
    expect(skippedUserTurn).toBeTruthy();
    expect(skippedUserTurn.isSkipped).toBe(true);
    
    // The skipped user should be at the end of the queue
    expect(queue[queue.length - 1].user).toBe(peekTurn.user);
    
    // The next turn should be the other user
    expect(nextTurn.user).toBe(queue[0].user);
  });

  test('should reset skip statuses daily', () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      tz: 'UTC'
    };

    // Initialize queue with one user skipped
    const schedule = [
      { user: user1, isSkipped: false, lastAcceptedDate: null },
      { user: user2, isSkipped: true, lastAcceptedDate: null }
    ];
    queueStore.setItem(channel, 'test', schedule);

    // Verify initial state
    let queue = queueStore.getItem(channel, 'test');
    expect(queue[1].isSkipped).toBe(true);

    // Run daily reset
    resetDailySkips(queueStore, channel, 'test', config);
    
    // Verify skip statuses are reset
    queue = queueStore.getItem(channel, 'test');
    expect(queue[0].isSkipped).toBe(false);
    expect(queue[1].isSkipped).toBe(false);
  });

  test('should handle skip when user is already in queue', () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      tz: 'UTC'
    };

    // Initialize queue
    const schedule = generateShuffledRotation([user1, user2]);
    queueStore.setItem(channel, 'test', schedule);

    // Skip user1 (should move them to end with skipped status)
    const nextTurn = handleUserSkip(queueStore, channel, 'test', user1, config);
    
    const queue = queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2);
    
    // Find user1 in the queue
    const user1Turn = queue.find(turn => turn.user === user1);
    expect(user1Turn).toBeTruthy();
    expect(user1Turn.isSkipped).toBe(true); // user1 should be marked as skipped
    expect(nextTurn).toBeTruthy(); // next turn should exist
  });

  test('should handle accept when user is already in queue', () => {
    // Create a rotation with 2 users
    const config = {
      members: [user1, user2],
      tz: 'UTC'
    };

    // Initialize queue
    const schedule = generateShuffledRotation([user1, user2]);
    queueStore.setItem(channel, 'test', schedule);

    // Accept user1 (should update their last accepted date)
    reorderAfterAccept(queueStore, channel, 'test', user1, config);
    
    const queue = queueStore.getItem(channel, 'test');
    expect(queue.length).toBe(2);
    
    // Find user1 in the queue
    const user1Turn = queue.find(turn => turn.user === user1);
    expect(user1Turn).toBeTruthy();
    expect(user1Turn.isSkipped).toBe(false);
    expect(user1Turn.lastAcceptedDate).toBeTruthy();
  });
});
