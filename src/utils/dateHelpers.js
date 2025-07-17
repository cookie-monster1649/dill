/**
 * Date and time utility functions for rotation scheduling.
 * 
 * This module contains helper functions for working with dates, weeks,
 * and timezone calculations used throughout the rotation system.
 */

/**
 * Maps weekday abbreviations to JavaScript Date.getDay() values.
 * Sunday = 0, Monday = 1, etc.
 */
const WEEKDAY_MAP = { 
  mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 
};

/**
 * Calculates the ISO week number for a given date.
 * Uses the ISO 8601 standard where weeks start on Monday.
 * 
 * @param {Date} date - The date to calculate the week number for
 * @returns {number} The ISO week number (1-53)
 * 
 * @example
 * const week = getWeekNumber(new Date('2024-01-15')); // Returns 3
 */
function getWeekNumber(date) {
  // Create a copy and set to UTC to avoid timezone issues
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  
  // Set to Thursday of the current week (ISO weeks start on Monday)
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  
  // Get the first day of the year
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  
  // Calculate week number
  return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

/**
 * Calculates the next N occurrences of a rotation based on its schedule.
 * 
 * @param {object} config - The rotation configuration
 * @param {string[]} config.days - Array of weekday abbreviations (e.g., ['mon', 'wed', 'fri'])
 * @param {string} config.time - Time in HH:MM format (e.g., '09:00')
 * @param {string} config.tz - Timezone string (e.g., 'Etc/GMT-5')
 * @param {string} config.frequency - Frequency: 'weekly', 'fortnightly', or 'monthly'
 * @param {string} config.startDate - ISO date string when rotation started
 * @param {number} count - Number of occurrences to calculate
 * @returns {Date[]} Array of Date objects representing the next occurrences
 * 
 * @example
 * const config = {
 *   days: ['mon', 'wed'],
 *   time: '09:00',
 *   tz: 'Etc/GMT-5',
 *   frequency: 'weekly',
 *   startDate: '2024-01-01T00:00:00.000Z'
 * };
 * const occurrences = getNextOccurrences(config, 5);
 */
function getNextOccurrences(config, count, startDate) {
  const occurrences = [];
  if (!config.days?.length || !config.time || !config.tz) return occurrences;

  const [hour, minute] = config.time.split(':');
  const daysOfWeek = config.days.map(day => WEEKDAY_MAP[day]);
  const anchorDate = config.startFromDate ? new Date(config.startFromDate) : new Date(config.startDate);
  const startWeek = getWeekNumber(anchorDate);
  const frequencyInterval = config.frequency === 'fortnightly' ? 2 : config.frequency === 'monthly' ? 4 : 1;

  let currentDate = startDate ? new Date(startDate) : new Date();
  currentDate.setSeconds(0, 0);

  // Check if today is a valid pick day and time has not passed
  if (
    daysOfWeek.includes(currentDate.getDay()) &&
    (
      currentDate.getHours() < parseInt(hour) ||
      (currentDate.getHours() === parseInt(hour) && currentDate.getMinutes() <= parseInt(minute))
    )
  ) {
    const currentWeek = getWeekNumber(currentDate);
    if ((currentWeek - startWeek) % frequencyInterval === 0) {
      const occurrenceDate = new Date(currentDate.getTime());
      occurrenceDate.setHours(parseInt(hour), parseInt(minute));
      occurrences.push(occurrenceDate);
    }
  }

  // Continue with future days
  while (occurrences.length < count) {
    currentDate.setDate(currentDate.getDate() + 1);
    if (daysOfWeek.includes(currentDate.getDay())) {
      const currentWeek = getWeekNumber(currentDate);
      if ((currentWeek - startWeek) % frequencyInterval === 0) {
        const occurrenceDate = new Date(currentDate.getTime());
        occurrenceDate.setHours(parseInt(hour), parseInt(minute));
        occurrences.push(occurrenceDate);
      }
    }
  }

  return occurrences;
}

/**
 * Formats a date into a human-readable string.
 * 
 * @param {Date} date - The date to format
 * @returns {string} Formatted date string or 'Invalid Date' if date is invalid
 * 
 * @example
 * const formatted = formatDate(new Date('2024-01-15')); // Returns 'Mon Jan 15 2024'
 */
function formatDate(date) {
  return date ? date.toDateString() : 'Invalid Date';
}

/**
 * Generates timezone options for the UI dropdown.
 * Creates options for UTC offsets from +12 to -14.
 * 
 * @returns {Array} Array of timezone option objects for Slack UI
 */
function generateTimezoneOptions() {
  return Array.from({ length: 27 }, (_, i) => {
    const offset = 12 - i; // Generates offsets from +12 down to -14
    const label = `UTC${offset >= 0 ? '+' : ''}${offset.toString().padStart(2, '0')}:00`;
    // Etc/GMT convention is inverted from standard UTC offsets
    const zone = `Etc/GMT${offset > 0 ? `-${offset}` : `+${Math.abs(offset)}`}`;
    return { 
      text: { type: 'plain_text', text: label }, 
      value: zone 
    };
  });
}

const { DateTime } = require('luxon');

/**
 * Formats a date into a human-readable string in the given timezone.
 * @param {Date|DateTime|string} date - The date to format
 * @param {string} tz - The IANA timezone string (e.g., 'Etc/GMT-10')
 * @returns {string} Formatted date string
 */
function formatDateTz(date, tz) {
  let dt = date instanceof DateTime ? date : DateTime.fromJSDate(date instanceof Date ? date : new Date(date));
  if (tz) dt = dt.setZone(tz);
  return dt.toFormat('ccc LLL dd yyyy'); // e.g., Tue Jul 15 2025
}

/**
 * Gets the ISO date string (YYYY-MM-DD) for a given date in the given timezone.
 * @param {Date|DateTime|string} date - The date
 * @param {string} tz - The IANA timezone string
 * @returns {string} ISO date string (YYYY-MM-DD)
 */
function getIsoDateTz(date, tz) {
  let dt = date instanceof DateTime ? date : DateTime.fromJSDate(date instanceof Date ? date : new Date(date));
  if (tz) dt = dt.setZone(tz);
  return dt.toISODate();
}

module.exports = {
  WEEKDAY_MAP,
  getWeekNumber,
  getNextOccurrences,
  formatDate,
  generateTimezoneOptions,
  formatDateTz,
  getIsoDateTz
}; 