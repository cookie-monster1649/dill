/**
 * Rotation management utility functions.
 * 
 * This module contains helper functions for managing rotation queues,
 * cycles, and user selection logic.
 */

/**
 * Generates a shuffled cycle of rotation members.
 * Creates a randomized list where each member appears exactly once.
 * 
 * @param {string[]} members - Array of user IDs to include in the cycle
 * @returns {Array} Array of turn objects with user ID and deferral status
 * 
 * @example
 * const members = ['U123', 'U456', 'U789'];
 * const cycle = generateShuffledCycle(members);
 * // Returns: [{ user: 'U456', isDeferred: false }, { user: 'U123', isDeferred: false }, ...]
 */
function generateShuffledCycle(members) {
  // Create a copy of the members array
  const queue = [...members];
  
  // Fisher-Yates shuffle algorithm
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]];
  }
  
  // Convert to turn objects with deferral status
  return queue.map(user => ({ user, isDeferred: false }));
}

/**
 * Gets or initializes the rotation schedule for a channel and rotation name.
 * The schedule maintains 3 cycles: current, next, and after-next.
 * 
 * @param {object} queueStore - The queue storage instance
 * @param {string} channel - The Slack channel ID
 * @param {string} name - The rotation name
 * @param {string[]} members - Array of user IDs in the rotation
 * @returns {Array} Array of cycles, where each cycle is an array of turn objects
 * 
 * @example
 * const schedule = getRotationSchedule(queueStore, 'C123', 'On-Call', ['U1', 'U2', 'U3']);
 * // Returns: [
 * //   [{ user: 'U2', isDeferred: false }, { user: 'U1', isDeferred: false }, ...], // Current cycle
 * //   [{ user: 'U3', isDeferred: false }, { user: 'U2', isDeferred: false }, ...], // Next cycle
 * //   [{ user: 'U1', isDeferred: false }, { user: 'U3', isDeferred: false }, ...]  // After-next cycle
 * // ]
 */
function getRotationSchedule(queueStore, channel, name, members) {
  let schedule = queueStore.getItem(channel, name);
  
  // Check if schedule is invalid or missing
  const isInvalid = !schedule || 
                   !Array.isArray(schedule) || 
                   (schedule.length > 0 && !Array.isArray(schedule[0]));
  
  if (isInvalid) {
    console.log(`[INFO] Initializing new schedule for ${name} in channel ${channel}`);
    schedule = [
      generateShuffledCycle(members), // Current cycle
      generateShuffledCycle(members), // Next cycle
      generateShuffledCycle(members)  // After-next cycle
    ];
    queueStore.setItem(channel, name, schedule);
    queueStore.save();
  }
  
  // Validate schedule structure
  if (!Array.isArray(schedule) || schedule.length === 0) {
    console.warn(`[WARN] Invalid schedule structure for ${name} in ${channel}, reinitializing`);
    schedule = [
      generateShuffledCycle(members),
      generateShuffledCycle(members),
      generateShuffledCycle(members)
    ];
    queueStore.setItem(channel, name, schedule);
    queueStore.save();
  }
  
  return schedule;
}

/**
 * Gets the next user from the rotation queue, handling cycle rotation.
 * When the current cycle is empty, it promotes the next cycle and generates a new one.
 * 
 * @param {object} queueStore - The queue storage instance
 * @param {string} channel - The Slack channel ID
 * @param {string} name - The rotation name
 * @param {object} config - The rotation configuration
 * @returns {{user: string, isDeferred: boolean} | null} The next user object or null if no members
 * 
 * @example
 * const turn = getNextUser(queueStore, 'C123', 'On-Call', { members: ['U1', 'U2'] });
 * // Returns: { user: 'U1', isDeferred: false } or null if no members
 */
function getNextUser(queueStore, channel, name, config) {
  const members = config.members || [];
  if (members.length === 0) {
    console.warn(`[WARN] Rotation ${name} in ${channel} has no members.`);
    return null;
  }

  let schedule = getRotationSchedule(queueStore, channel, name, members);
  
  // If current cycle is empty, promote next cycle
  if (schedule[0].length === 0) {
    console.log(`[INFO] Current cycle for ${name} is empty. Promoting next cycle.`);
    schedule.shift(); // Remove empty current cycle
    
    // Ensure we always have 3 cycles
    if (schedule.length < 3) {
      schedule.push(generateShuffledCycle(members));
    }
  }
  
  // Get the next turn from the current cycle
  const turn = schedule[0].shift();
  
  // Save the updated schedule
  queueStore.setItem(channel, name, schedule);
  queueStore.save();
  
  return turn;
}

/**
 * Handles user skipping logic by moving the skipped user to the back of their cycle.
 * If the user is at the end of a cycle, they get marked as "deferred" and moved to the next cycle.
 * 
 * @param {object} queueStore - The queue storage instance
 * @param {string} channel - The Slack channel ID
 * @param {string} name - The rotation name
 * @param {string} skippedUserId - The user ID being skipped
 * @param {object} config - The rotation configuration
 * @returns {{user: string, isDeferred: boolean} | null} The next user object or null if no members
 */
function handleUserSkip(queueStore, channel, name, skippedUserId, config) {
  const members = config.members || [];
  let schedule = getRotationSchedule(queueStore, channel, name, members);
  
  // Add skipped user to the back of the current cycle
  schedule[0].push({ user: skippedUserId, isDeferred: false });
  
  // If current cycle is now empty, promote next cycle
  if (schedule[0].length === 0) {
    schedule.shift();
    if (schedule.length < 3) {
      schedule.push(generateShuffledCycle(members));
    }
  }
  
  // Get the next person
  const nextTurn = schedule[0].shift();
  
  // Save the updated schedule
  queueStore.setItem(channel, name, schedule);
  queueStore.save();
  
  return nextTurn;
}

/**
 * Handles future skip logic for picks that haven't happened yet.
 * Removes the user from their scheduled position and moves them to the back of their cycle.
 * 
 * @param {object} queueStore - The queue storage instance
 * @param {string} channel - The Slack channel ID
 * @param {string} name - The rotation name
 * @param {number} index - The index of the pick to skip (0-based)
 * @param {object} config - The rotation configuration
 */
function handleFutureSkip(queueStore, channel, name, index, config) {
  const members = config.members || [];
  let schedule = getRotationSchedule(queueStore, channel, name, members);
  
  const currentCycle = schedule[0];
  let skippedTurn;
  
  // Handle skip within current cycle
  if (index < currentCycle.length) {
    skippedTurn = currentCycle.splice(index, 1)[0];
    
    // If this was the last item in the cycle, move to next cycle as deferred
    if (index === currentCycle.length) {
      if (schedule.length < 2) {
        schedule.push(generateShuffledCycle(members));
      }
      schedule[1].push({ user: skippedTurn.user, isDeferred: true });
    } else {
      // Move to back of current cycle
      currentCycle.push(skippedTurn);
    }
  } else {
    // Handle skip in future cycles
    let cumulativeIndex = currentCycle.length;
    for (let i = 1; i < schedule.length; i++) {
      const futureCycle = schedule[i];
      if (index < cumulativeIndex + futureCycle.length) {
        const indexInCycle = index - cumulativeIndex;
        skippedTurn = futureCycle.splice(indexInCycle, 1)[0];
        futureCycle.push(skippedTurn);
        break;
      }
      cumulativeIndex += futureCycle.length;
    }
  }
  
  // Save the updated schedule
  queueStore.setItem(channel, name, schedule);
  queueStore.save();
}

module.exports = {
  generateShuffledCycle,
  getRotationSchedule,
  getNextUser,
  handleUserSkip,
  handleFutureSkip
}; 