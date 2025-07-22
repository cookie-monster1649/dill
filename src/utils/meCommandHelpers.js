// NOTE: This logic is intentionally isolated from the overview/modal logic. Changes here do not affect other systems.
const { DateTime } = require('luxon');

/**
 * Returns the next pick date for a user in a rotation, or null if not found in the lookahead window.
 * @param {Array<Array<{user: string}>>} queue - The rotation queue (array of cycles, each an array of turns)
 * @param {Object} config - The rotation config (must have days, time, tz, startFromDate)
 * @param {string} userId - The Slack user ID to look for
 * @param {number} maxLookahead - Max number of picks to look ahead (default 30)
 * @returns {Date|null} - The next pick date for the user, or null if not found
 */
function getUserNextPickDate(queue, config, userId, maxLookahead = 30) {
  const flatQueue = queue.flat();
  if (!flatQueue.length) return null;
  // Start from startFromDate if present, else today in rotation tz
  let date = config.startFromDate
    ? DateTime.fromISO(config.startFromDate, { zone: config.tz })
    : DateTime.now().setZone(config.tz);
  let found = null;
  let pickIdx = 0;
  for (let i = 0; i < Math.min(flatQueue.length, maxLookahead); i++) {
    // Find the next valid pick day
    while (!config.days.includes(date.toFormat('ccc').toLowerCase().slice(0,3))) {
      date = date.plus({ days: 1 });
    }
    if (flatQueue[i].user === userId) {
      found = date.toJSDate();
      break;
    }
    date = date.plus({ days: 1 });
  }
  return found;
}

module.exports = { getUserNextPickDate }; 