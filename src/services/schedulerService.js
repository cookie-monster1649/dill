/**
 * Scheduling service for managing rotation cron jobs.
 * 
 * This module handles the creation, management, and cleanup of scheduled
 * rotation picks using cron jobs.
 */

const { CronJob } = require('cron');
const { getWeekNumber } = require('../utils/dateHelpers');

/**
 * Service for managing scheduled rotation jobs.
 */
class SchedulerService {
  /**
   * Creates a new SchedulerService instance.
   */
  constructor() {
    // Map to hold all active CronJob instances, keyed by "channel:name"
    this.scheduledJobs = new Map();
  }

  /**
   * Creates and starts a CronJob with standardized logging.
   * 
   * @param {string} cronExpr - Cron expression for the job
   * @param {string} timezone - Timezone for the job
   * @param {Function} onTick - Function to execute when job triggers
   * @param {string} description - Human-readable description for logging
   * @returns {CronJob | null} The created job, or null if creation failed
   * 
   * @example
   * const job = schedulerService.createCronJob(
   *   '0 9 * * 1,3,5',
   *   'Etc/GMT-5',
   *   () => console.log('Job triggered'),
   *   'PICK job for On-Call'
   * );
   */
  createCronJob(cronExpr, timezone, onTick, description) {
    try {
      const job = new CronJob(cronExpr, onTick, null, true, timezone);
      console.log(`[INFO] Scheduled ${description} @ ${cronExpr} (${timezone})`);
      return job;
    } catch (err) {
      console.error(`[ERROR] Scheduling ${description} failed:`, err);
      return null;
    }
  }

  /**
   * Schedules a rotation job based on its configuration.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} name - The rotation name
   * @param {object} config - The rotation configuration
   * @param {Function} onPickCallback - Function to call when pick should be triggered
   */
  scheduleJob(channel, name, config, onPickCallback) {
    const jobKey = `${channel}:${name}`;
    
    // Stop existing job if it exists
    if (this.scheduledJobs.has(jobKey)) {
      const { pickJob } = this.scheduledJobs.get(jobKey);
      if (pickJob) pickJob.stop();
      this.scheduledJobs.delete(jobKey);
    }
    
    let pickJob = null;
    
    // Only schedule if we have the required configuration
    if (config.days?.length > 0 && config.time && config.tz) {
      const [hour, minute] = config.time.split(':');
      const days = config.days.map(d => {
        const dayMap = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };
        return dayMap[d];
      }).join(',');
      
      const pickCronExpr = `${minute} ${hour} * * ${days}`;
      const rotationStartDate = new Date(config.startDate);
      const startWeek = getWeekNumber(rotationStartDate);
      const frequencyInterval = config.frequency === 'fortnightly' ? 2 : 
                               config.frequency === 'monthly' ? 4 : 1;
      
      const onPickTick = () => {
        const currentWeek = getWeekNumber(new Date());
        if ((currentWeek - startWeek) % frequencyInterval === 0) {
          onPickCallback(channel, name);
        }
      };
      
      pickJob = this.createCronJob(pickCronExpr, config.tz, onPickTick, `PICK job for ${name}`);
    }
    
    // Store the job if it was created successfully
    if (pickJob) {
      this.scheduledJobs.set(jobKey, { pickJob });
    }
  }

  /**
   * Stops and removes a specific rotation job.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} name - The rotation name
   */
  stopJob(channel, name) {
    const jobKey = `${channel}:${name}`;
    if (this.scheduledJobs.has(jobKey)) {
      const { pickJob } = this.scheduledJobs.get(jobKey);
      if (pickJob) pickJob.stop();
      this.scheduledJobs.delete(jobKey);
      console.log(`[INFO] Stopped job for ${name} in ${channel}`);
    }
  }

  /**
   * Stops all scheduled jobs.
   */
  stopAllJobs() {
    this.scheduledJobs.forEach(({ pickJob }, jobKey) => {
      if (pickJob) pickJob.stop();
    });
    this.scheduledJobs.clear();
    console.log('[INFO] Stopped all scheduled jobs');
  }

  /**
   * Gets the number of active scheduled jobs.
   * 
   * @returns {number} Number of active jobs
   */
  getActiveJobCount() {
    return this.scheduledJobs.size;
  }

  /**
   * Gets information about all active jobs.
   * 
   * @returns {Array} Array of job information objects
   */
  getActiveJobs() {
    const jobs = [];
    this.scheduledJobs.forEach(({ pickJob }, jobKey) => {
      const [channel, name] = jobKey.split(':');
      jobs.push({
        channel,
        name,
        isRunning: pickJob ? pickJob.running : false,
        nextDate: pickJob ? pickJob.nextDate() : null
      });
    });
    return jobs;
  }

  /**
   * Checks if a specific job is scheduled.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} name - The rotation name
   * @returns {boolean} True if job is scheduled
   */
  isJobScheduled(channel, name) {
    return this.scheduledJobs.has(`${channel}:${name}`);
  }
}

module.exports = SchedulerService; 