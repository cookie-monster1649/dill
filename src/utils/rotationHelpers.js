/**
 * @typedef {Object} Turn
 * @property {string} user       - The user ID.
 * @property {boolean} isDeferred - Whether this turn is deferred from a prior cycle.
 */

const NUM_CYCLES = 3;

/**
 * Transactionally set and save the queueStore.
 * @private
 */
function persistSchedule(queueStore, channel, name, schedule) {
  queueStore.setItem(channel, name, schedule);
  queueStore.save();
}

/**
 * Ensure we have exactly NUM_CYCLES cycles (arrays) in the schedule.
 * @private
 */
function ensureCycles(schedule, members, randomFn) {
  const out = Array.isArray(schedule) ? [...schedule] : [];
  while (out.length < NUM_CYCLES) {
    out.push(generateShuffledCycle(members, randomFn));
  }
  if (out.length > NUM_CYCLES) {
    out.length = NUM_CYCLES;
  }
  return out;
}

/**
 * Generates a shuffled cycle of rotation members.
 * Creates a randomized list where each member appears exactly once.
 * Allows injection of a custom PRNG for deterministic testing.
 *
 * @param {string[]} members            - Array of user IDs to include in the cycle
 * @param {() => number} [randomFn]    - Function returning [0,1) for randomness (defaults to Math.random)
 * @returns {Turn[]}                   - Array of turn objects
 */
function generateShuffledCycle(members, randomFn = Math.random) {
  if (!Array.isArray(members)) {
    throw new TypeError('members must be an array of user IDs');
  }
  const queue = [...members];
  // Fisher–Yates shuffle
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(randomFn() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]];
  }
  return queue.map(user => ({ user, isDeferred: false }));
}

/**
 * Gets or initializes the rotation schedule for a channel and rotation name.
 * Maintains exactly three cycles in storage.
 *
 * @param {object}   queueStore       - The queue storage instance
 * @param {string}   channel          - The Slack channel ID
 * @param {string}   name             - The rotation name
 * @param {string[]} members          - Array of user IDs in the rotation
 * @param {() => number} [randomFn]   - Optional PRNG for shuffle
 * @returns {Turn[][]}                - Array of cycles (each an array of turns)
 */
function getRotationSchedule(queueStore, channel, name, members, randomFn) {
  let schedule = queueStore.getItem(channel, name);

  // Validate structure: must be array of length NUM_CYCLES of arrays
  const valid = Array.isArray(schedule) &&
                schedule.length === NUM_CYCLES &&
                schedule.every(c => Array.isArray(c));

  if (!valid) {
    console.info(`[INFO] Initializing schedule for '${name}' in channel ${channel}`);
    schedule = Array.from({ length: NUM_CYCLES }, () =>
      generateShuffledCycle(members, randomFn)
    );
    persistSchedule(queueStore, channel, name, schedule);
  }

  return schedule;
}

/**
 * Promotes the next cycle if the current one is empty, ensuring exactly NUM_CYCLES cycles.
 *
 * @private
 */
function promoteCycleIfEmpty(schedule, members, randomFn) {
  if (schedule[0].length === 0) {
    console.info('[INFO] Promoting rotation cycles: current cycle empty');
    schedule.shift();
    schedule.push(generateShuffledCycle(members, randomFn));
  }
  return schedule;
}

/**
 * Gets the next user from the rotation queue, handling cycle rotation.
 *
 * @param {object} queueStore       - The queue storage instance
 * @param {string} channel          - The Slack channel ID
 * @param {string} name             - The rotation name
 * @param {object} config           - The rotation configuration
 * @param {string[]} config.members - Array of user IDs
 * @param {() => number} [randomFn]  - Optional PRNG for shuffle
 * @returns {Turn|null}             - The next turn or null if none
 */
function getNextUser(queueStore, channel, name, config, randomFn) {
  const members = Array.isArray(config.members) ? config.members : [];
  if (members.length === 0) {
    console.warn(`[WARN] Rotation '${name}' in ${channel} has no members.`);
    return null;
  }

  let schedule = getRotationSchedule(queueStore, channel, name, members, randomFn);
  schedule = promoteCycleIfEmpty(schedule, members, randomFn);

  const turn = schedule[0].shift() || null;
  console.debug(`[DEBUG] Next user for '${name}':`, turn && turn.user);

  persistSchedule(queueStore, channel, name, schedule);
  return turn;
}

/**
 * Handles user skipping logic by moving the skipped user within their cycle.
 * If skipped from the end, they are deferred to next cycle.
 *
 * @param {object} queueStore         - The queue storage instance
 * @param {string} channel            - The Slack channel ID
 * @param {string} name               - The rotation name
 * @param {string} skippedUserId      - The user ID being skipped
 * @param {object} config             - The rotation configuration
 * @param {string[]} config.members   - Array of user IDs
 * @param {() => number} [randomFn]   - Optional PRNG for shuffle
 * @returns {Turn|null}               - The next turn or null
 */
function handleUserSkip(queueStore, channel, name, skippedUserId, config, randomFn) {
  const members = Array.isArray(config.members) ? config.members : [];
  let schedule = getRotationSchedule(queueStore, channel, name, members, randomFn);

  const cycle0 = schedule[0];
  const origLen = cycle0.length;
  const idx = cycle0.findIndex(t => t.user === skippedUserId);
  if (idx === -1) {
    console.warn(`[WARN] Skipped user '${skippedUserId}' not in current cycle.`);
    return null;
  }

  const [skippedTurn] = cycle0.splice(idx, 1);
  // If was last in cycle, defer to next
  if (idx === origLen - 1) {
    skippedTurn.isDeferred = true;
    if (schedule.length < 2) {
      schedule.push(generateShuffledCycle(members, randomFn));
    }
    schedule[1].push(skippedTurn);
  } else {
    skippedTurn.isDeferred = false;
    cycle0.push(skippedTurn);
  }

  // Then hand out the next turn
  schedule = promoteCycleIfEmpty(schedule, members, randomFn);
  const next = schedule[0].shift() || null;

  persistSchedule(queueStore, channel, name, schedule);
  return next;
}

/**
 * Handles skipping a future pick by global index, moving them to back of their cycle.
 *
 * @param {object} queueStore         - The queue storage instance
 * @param {string} channel            - The Slack channel ID
 * @param {string} name               - The rotation name
 * @param {number} index              - Global 0-based pick index across cycles
 * @param {object} config             - The rotation configuration
 * @param {string[]} config.members   - Array of user IDs
 * @param {() => number} [randomFn]   - Optional PRNG for shuffle
 */
function handleFutureSkip(queueStore, channel, name, index, config, randomFn) {
  const members = Array.isArray(config.members) ? config.members : [];
  let schedule = getRotationSchedule(queueStore, channel, name, members, randomFn);

  let cumulative = 0;
  let skippedTurn;
  for (let cycleIdx = 0; cycleIdx < schedule.length; cycleIdx++) {
    const cycle = schedule[cycleIdx];
    if (index < cumulative + cycle.length) {
      const local = index - cumulative;
      // Remove the skipped turn
      [skippedTurn] = cycle.splice(local, 1);
      // If was last in cycle, defer to next
      if (local === cycle.length) { // after splice, cycle.length is one less
        skippedTurn.isDeferred = true;
        if (schedule.length < cycleIdx + 2) {
          schedule.push(generateShuffledCycle(members, randomFn));
        }
        schedule[cycleIdx + 1].push(skippedTurn);
      } else {
        skippedTurn.isDeferred = false;
        cycle.push(skippedTurn);
      }
      break;
    }
    cumulative += cycle.length;
  }

  if (!skippedTurn) {
    console.warn(`[WARN] Future skip index ${index} out of range.`);
  }

  persistSchedule(queueStore, channel, name, schedule);
}

/**
 * Peeks at the next user in the rotation queue without removing them.
 *
 * @param {object} queueStore         - The queue storage instance
 * @param {string} channel            - The Slack channel ID
 * @param {string} name               - The rotation name
 * @param {object} config             - The rotation configuration
 * @param {string[]} config.members   - Array of user IDs
 * @returns {Turn|null}               - The next turn or null
 */
function peekNextUser(queueStore, channel, name, config) {
  const members = Array.isArray(config.members) ? config.members : [];
  if (members.length === 0) return null;

  const schedule = getRotationSchedule(queueStore, channel, name, members);
  const nextCycle = schedule.find(c => c.length > 0) || [];
  return nextCycle[0] || null;
}

module.exports = {
  generateShuffledCycle,
  getRotationSchedule,
  getNextUser,
  handleUserSkip,
  handleFutureSkip,
  peekNextUser
};