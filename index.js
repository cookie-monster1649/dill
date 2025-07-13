// index.js
require('dotenv').config();

const { App, SocketModeReceiver, LogLevel } = require('@slack/bolt');
const fs = require('fs');
const path = require('path');
const { CronJob } = require('cron');

// ─── Data Store Module ─────────────────────────────────────────────────────────
// In a production environment, this class would be in its own
// file (e.g., `store.js`) and imported via `require('./store')`. This separation
// keeps the main file focused on application logic and makes the data layer
// independently testable.

/**
 * A simple file-based key-value store.
 * DESIGN CHOICE: Loads the entire file into memory on startup and saves on demand.
 * This is more performant than reading/writing on every action. For a low-traffic
 * bot, this is a reasonable approach. For high concurrency, a proper database
 * (like SQLite or Redis) would be necessary to prevent race conditions.
 */
class NestedStore {
  constructor(fileName) {
    this.filePath = path.resolve(__dirname, fileName);
    this._load();
  }

  // Loads the store from disk. If the file doesn't exist, it starts fresh.
  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const fileContent = fs.readFileSync(this.filePath, 'utf8');
        if (fileContent.trim()) {
          this.data = JSON.parse(fileContent);
        } else {
          this.data = {};
        }
      } else {
        this.data = {};
      }
    } catch (error) {
      console.error(`[ERROR] Failed to load store from ${this.filePath}:`, error);
      this.data = {};
    }
  }

  // Saves the current in-memory store to disk. Must be called after any state modification.
  save() {
    try {
      // Create backup before saving
      if (fs.existsSync(this.filePath)) {
        const backupPath = `${this.filePath}.backup`;
        fs.copyFileSync(this.filePath, backupPath);
      }
      
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
    } catch (error) {
      console.error(`[ERROR] FATAL: Could not write to store file at ${this.filePath}`, error);
    }
  }

  get(key) { return this.data[key] || {}; }
  getItem(key, subKey) { return (this.data[key] || {})[subKey]; }
  setItem(key, subKey, value) {
    if (!this.data[key]) this.data[key] = {};
    this.data[key][subKey] = value;
  }
  deleteItem(key, subKey) {
    if (this.data[key]?.[subKey] !== undefined) {
      delete this.data[key][subKey];
      if (Object.keys(this.data[key]).length === 0) {
        delete this.data[key];
      }
    }
  }
}

// ─── Constants & Configuration ─────────────────────────────────────────────────
const configStore = new NestedStore('configs.json');
const queueStore = new NestedStore('rotations.json');
const stateStore = new NestedStore('activestate.json');

// Rate limiting for user actions
const userActionCooldowns = new Map();
const RATE_LIMIT_WINDOW = 5000; // 5 seconds
const RATE_LIMIT_MAX_ACTIONS = 3; // Max 3 actions per window

// Caching for frequently accessed data
const rotationCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const CACHE_CLEANUP_INTERVAL = 10 * 60 * 1000; // 10 minutes

const WEEKDAY_MAP = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };

// Dynamically generate timezone options to avoid maintaining a large, static array.
const TIMEZONE_OPTIONS = Array.from({ length: 27 }, (_, i) => {
    const offset = 12 - i; // Generates offsets from +12 down to -14
    const label = `UTC${offset >= 0 ? '+' : ''}${offset.toString().padStart(2, '0')}:00`;
    // Etc/GMT convention is inverted from standard UTC offsets
    const zone = `Etc/GMT${offset > 0 ? `-${offset}` : `+${Math.abs(offset)}`}`;
    return { text: { type: 'plain_text', text: label }, value: zone };
});

// ─── Bolt App Setup ────────────────────────────────────────────────────────────
const socketReceiver = new SocketModeReceiver({
  appToken: process.env.SLACK_APP_TOKEN,
  logLevel: LogLevel.WARN,
});
const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  receiver: socketReceiver,
  logLevel: LogLevel.INFO,
});

// ─── Queue, Scheduling & Date Helpers ────────────────────────────────────────
function generateShuffledCycle(members) {
  const queue = [...members];
  for (let i = queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [queue[i], queue[j]] = [queue[j], queue[i]];
  }
  return queue.map(user => ({ user, isDeferred: false }));
}

function getRotationSchedule(channel, name, members) {
  let schedule = queueStore.getItem(channel, name);
  const isInvalid = !schedule || !Array.isArray(schedule) || (schedule.length > 0 && !Array.isArray(schedule[0]));
  if (isInvalid) {
    console.log(`[INFO] Initializing new schedule for ${name} in channel ${channel}`);
    schedule = [generateShuffledCycle(members), generateShuffledCycle(members), generateShuffledCycle(members)];
    queueStore.setItem(channel, name, schedule);
    queueStore.save();
  }
  
  // Validate schedule structure
  if (!Array.isArray(schedule) || schedule.length === 0) {
    console.warn(`[WARN] Invalid schedule structure for ${name} in ${channel}, reinitializing`);
    schedule = [generateShuffledCycle(members), generateShuffledCycle(members), generateShuffledCycle(members)];
    queueStore.setItem(channel, name, schedule);
    queueStore.save();
  }
  
  return schedule;
}

function getWeekNumber(d) {
    d = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

function getNextOccurrences(cfg, count) {
    const occurrences = [];
    if (!cfg.days?.length || !cfg.time || !cfg.tz) return occurrences;
    
    const [h, m] = cfg.time.split(':');
    const daysOfWeek = cfg.days.map(d => WEEKDAY_MAP[d]);
    const rotationStartDate = new Date(cfg.startDate);
    const startWeek = getWeekNumber(rotationStartDate);
    const frequencyInterval = cfg.frequency === 'fortnightly' ? 2 : cfg.frequency === 'monthly' ? 4 : 1;

    let currentDate = new Date();
    currentDate.setSeconds(0, 0);

    while (occurrences.length < count) {
        currentDate.setDate(currentDate.getDate() + 1);
        
        if (daysOfWeek.includes(currentDate.getDay())) {
            const currentWeek = getWeekNumber(currentDate);
            if ((currentWeek - startWeek) % frequencyInterval === 0) {
                const newDate = new Date(currentDate.getTime());
                newDate.setHours(parseInt(h), parseInt(m));
                occurrences.push(newDate);
            }
        }
    }
    return occurrences;
}

function formatDate(date) {
    return date ? date.toDateString() : 'Invalid Date';
}

// ─── View Builders & Slack API Helpers ────────────────────────────────────────
/**
 * Check if a user is rate limited
 * @param {string} userId The user ID to check
 * @returns {boolean} True if user is rate limited
 */
function isUserRateLimited(userId) {
  const now = Date.now();
  const userActions = userActionCooldowns.get(userId) || [];
  
  // Remove old actions outside the window
  const recentActions = userActions.filter(timestamp => now - timestamp < RATE_LIMIT_WINDOW);
  
  if (recentActions.length >= RATE_LIMIT_MAX_ACTIONS) {
    return true;
  }
  
  // Add current action
  recentActions.push(now);
  userActionCooldowns.set(userId, recentActions);
  
  return false;
}

/**
 * Get cached rotation data or fetch from store
 * @param {string} channel The channel ID
 * @param {string} name The rotation name
 * @returns {object} The rotation configuration
 */
function getCachedRotation(channel, name) {
  const cacheKey = `${channel}:${name}`;
  const cached = rotationCache.get(cacheKey);
  
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }
  
  const data = configStore.getItem(channel, name);
  rotationCache.set(cacheKey, { data, timestamp: Date.now() });
  return data;
}

/**
 * Invalidate cache for a specific rotation
 * @param {string} channel The channel ID
 * @param {string} name The rotation name
 */
function invalidateRotationCache(channel, name) {
  const cacheKey = `${channel}:${name}`;
  rotationCache.delete(cacheKey);
}

/**
 * Clean up expired cache entries
 */
function cleanupCache() {
  const now = Date.now();
  for (const [key, value] of rotationCache.entries()) {
    if (now - value.timestamp > CACHE_TTL) {
      rotationCache.delete(key);
    }
  }
}

/**
 * A hardened Slack API call wrapper with a simple retry mechanism.
 * @param {Function} apiMethod The Slack API method to call (e.g., app.client.chat.postMessage).
 * @param {object} args The arguments for the API method.
 * @param {number} retries The number of retries to attempt.
 * @returns {Promise<object>} The result of the API call.
 */
async function slackApiCall(apiMethod, args, retries = 1) {
    try {
        return await apiMethod(args);
    } catch (error) {
        console.error(`[ERROR] Slack API call failed: ${error.message}`);
        if (retries > 0) {
            console.log(`[INFO] Retrying in 1 second...`);
            await new Promise(res => setTimeout(res, 1000));
            return slackApiCall(apiMethod, args, retries - 1);
        }
        // Re-throw the error after the final attempt fails.
        throw error;
    }
}

// ─── View Builders ─────────────────────────────────────────────────────────────
function buildNewRotationView(channel, preName = '') {
  const existingConfig = preName ? configStore.getItem(channel, preName) : null;
  const members = (existingConfig || {}).members || [];
  
  const dayOptions = [
    {text:{type:'plain_text',text:'Mon'},value:'mon'},
    {text:{type:'plain_text',text:'Tue'},value:'tue'},
    {text:{type:'plain_text',text:'Wed'},value:'wed'},
    {text:{type:'plain_text',text:'Thu'},value:'thu'},
    {text:{type:'plain_text',text:'Fri'},value:'fri'},
    {text:{type:'plain_text',text:'Sat'},value:'sat'},
    {text:{type:'plain_text',text:'Sun'},value:'sun'}
  ];

  const summaryAndDisplayOptions = [
    { text: { type: 'plain_text', text: 'Post a weekly schedule summary' }, value: 'postWeeklySummary' },
    { text: { type: 'plain_text', text: 'Only post the summary on Mondays' }, value: 'summaryOnlyOnMondays' },
    { text: { type: 'plain_text', text: 'Show full current and next cycle in overview' }, value: 'show_full_cycle' }
  ];

  const frequencyOptions = [
      { text: { type: 'plain_text', text: 'Weekly' }, value: 'weekly' },
      { text: { type: 'plain_text', text: 'Fortnightly' }, value: 'fortnightly' },
      { text: { type: 'plain_text', text: 'Monthly (every 4 weeks)' }, value: 'monthly' }
  ];

  const initialDayOptions = existingConfig?.days ? dayOptions.filter(opt => existingConfig.days.includes(opt.value)) : [];
  const initialSummaryAndDisplayOptions = [];
  if (existingConfig?.postWeeklySummary) initialSummaryAndDisplayOptions.push(summaryAndDisplayOptions[0]);
  if (existingConfig?.summaryOnlyOnMondays) initialSummaryAndDisplayOptions.push(summaryAndDisplayOptions[1]);
  if (existingConfig?.show_full_cycle) initialSummaryAndDisplayOptions.push(summaryAndDisplayOptions[2]);
  const initialFrequencyOption = existingConfig?.frequency ? frequencyOptions.find(opt => opt.value === existingConfig.frequency) : frequencyOptions[0];
  const initialTimezoneOption = existingConfig?.tz ? TIMEZONE_OPTIONS.find(opt => opt.value === existingConfig.tz) : null;
  
  return {
    type: 'modal',
    callback_id: 'dill_new',
    private_metadata: JSON.stringify({ channel, editingName: preName }),
    title: { type:'plain_text', text: preName ? 'Edit Rotation' : 'New Rotation' },
    close: { type:'plain_text', text:'Cancel' },
    submit: { type:'plain_text', text:'Save' },
    blocks: [
      { type:'input', block_id:'name_block', label:{type:'plain_text',text:'Name'},
        element:{type:'plain_text_input',action_id:'name_input',initial_value: preName} },
      { type:'input', block_id:'member_block', label:{type:'plain_text',text:'Members'},
        element:{type:'multi_users_select',action_id:'members_select',
          ...(members.length > 0 && { initial_users: members })
        } },
      { type: 'divider' },
      { type: 'header', text: { type: 'plain_text', text: 'Schedule' } },
      { type:'input', block_id:'frequency_block', label:{type:'plain_text',text:'Frequency'},
        element:{type:'static_select', action_id:'frequency_select',
          placeholder: { type: 'plain_text', text: 'Select frequency' },
          initial_option: initialFrequencyOption,
          options: frequencyOptions
        } },
      { type:'input', block_id:'schedule_days', label:{type:'plain_text',text:'On'},
        element:{type:'multi_static_select',action_id:'days_select',
          ...(initialDayOptions.length > 0 && { initial_options: initialDayOptions }),
          options: dayOptions
        } },
      { type:'input', block_id:'schedule_time', label:{type:'plain_text',text:'At (Time)'},
        element:{type:'timepicker',action_id:'time_input',
          placeholder:{type:'plain_text',text:'Select time'},
          ...(existingConfig?.time && { initial_time: existingConfig.time })
        } },
      { type:'input', block_id:'schedule_tz', label:{type:'plain_text',text:'In (Timezone)'},
        element:{type:'static_select', action_id:'tz_select',
          placeholder: { type: 'plain_text', text: 'Select a timezone' },
          ...(initialTimezoneOption && { initial_option: initialTimezoneOption }),
          options: TIMEZONE_OPTIONS
        } },
      { type: 'divider' },
      { type:'input', optional: true, block_id:'timeout_block', label:{type:'plain_text',text:'Timeout (minutes)'},
        element:{type:'plain_text_input',action_id:'timeout_input',
          placeholder:{type:'plain_text',text:'(optional) e.g., 10'},
          ...(existingConfig?.timeout && { initial_value: existingConfig.timeout.toString() })
        } },
      { type: 'divider' },
      { type: 'input', optional: true, block_id: 'summary_options_block', label: {type: 'plain_text', text: 'Weekly Summary & Display Options'},
        element: { type: 'checkboxes', action_id: 'summary_options_select',
          ...(initialSummaryAndDisplayOptions.length > 0 && { initial_options: initialSummaryAndDisplayOptions }),
          options: summaryAndDisplayOptions
        }
      }
    ]
  };
}

async function buildRotationsViewBlocks(channel) {
  // Cache the config data to avoid multiple storage reads
  const channelConfig = configStore.get(channel);
  const rotations = Object.keys(channelConfig);
  const blocks = [];

  // Pre-filter valid rotations to avoid repeated checks
  const validRotations = rotations.filter(r => {
    const cfg = channelConfig[r];
    return typeof cfg === 'object' && cfg !== null && Array.isArray(cfg.days);
  });

  if (validRotations.length > 0) {
    blocks.push({ type: 'header', text: { type: 'plain_text', text: 'Existing rotations' } });
    blocks.push({ type: 'context', elements: [{type: 'mrkdwn', text: '_The order/date may change with Skips._'}]})

    for (const name of validRotations) {
      const cfg = channelConfig[name];
      const members = cfg.members || [];
      const schedule = getRotationSchedule(channel, name, members);
      const displayCount = cfg.show_full_cycle ? schedule[0].length + (schedule[1] || []).length : 5;

      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${name}*` } });

      if (cfg.days?.length > 0 && cfg.time && cfg.tz && members.length > 0) {
        try {
          // Respect the show_full_cycle setting, but cap at a reasonable maximum for performance
          const maxDisplayCount = cfg.show_full_cycle ? Math.min(displayCount, 20) : Math.min(displayCount, 5);
          const occurrences = getNextOccurrences(cfg, maxDisplayCount);
          const displayQueue = schedule.flat();
          
          for (let i = 0; i < maxDisplayCount && i < occurrences.length && i < displayQueue.length; i++) {
            const turn = displayQueue[i];
            const date = occurrences[i];
            const formattedDate = formatDate(date);
            
            let userText = `<@${turn.user}>`;
            if (turn.isDeferred) userText += ' _(deferred)_';
            
            const value = JSON.stringify({ channel, name, user: turn.user, index: i });
            blocks.push({
              type: 'section',
              text: { type: 'mrkdwn', text: `• ${formattedDate}: ${userText}` },
              accessory: {
                type: 'button',
                text: { type: 'plain_text', text: 'Skip', emoji: true },
                action_id: 'future_skip',
                value
              }
            });
            
            const currentCycleLength = schedule[0].length;
            if (i === currentCycleLength - 1 && i < maxDisplayCount - 1) {
              blocks.push({ type: 'divider' });
            }
          }
        } catch (error) {
          console.error(`Error calculating next dates for "${name}":`, error);
          blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_Could not calculate schedule._' } });
        }
      } else if (members.length === 0) {
        blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_This rotation has no members._' } });
      } else {
        blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_Rotation is missing a schedule (days, time, or timezone)._' } });
      }

      blocks.push({
        type: 'actions',
        elements: [
          { type: 'button', text: { type: 'plain_text', text: 'Edit' }, action_id: 'edit_rotation', value: name },
          { type: 'button', text: { type: 'plain_text', text: 'Delete' }, action_id: 'delete_rotation_start', value: name, style: 'danger' }
        ]
      });
      blocks.push({ type: 'divider' });
    }
  } else {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: "Welcome to Dill Rotations! 🥒\n\nThis bot helps you manage on-call shifts and other scheduled hand-offs. There are no rotations set up in this channel yet." }
    });
  }

  blocks.push({ type: 'divider' });
  blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: '*Create a new rotation*' },
    accessory: { type: 'button', text: { type: 'plain_text', text: 'New Rotation' }, action_id: 'create_new', style: 'primary' }
  });

  return blocks;
}

async function openNewRotationModal(client, trigger_id, channel, preName = '') {
    await client.views.open({
        trigger_id,
        view: buildNewRotationView(channel, preName)
    });
}

async function openSelectModal(client, trigger_id, channel) {
    try {
        // Add a timeout to prevent the function from taking too long
        const timeoutPromise = new Promise((_, reject) => {
            setTimeout(() => reject(new Error('TIMEOUT')), 2000); // 2 second timeout
        });
        
        const blocksPromise = buildRotationsViewBlocks(channel);
        const blocks = await Promise.race([blocksPromise, timeoutPromise]);
        
        await client.views.open({
          trigger_id,
          view: {
            type: 'modal',
            callback_id: 'dill_select',
            private_metadata: channel,
            title: { type: 'plain_text', text: 'Dill Rotations' },
            close: { type: 'plain_text', text: 'Close' },
            blocks
          }
        });
    } catch (error) {
        if (error.message === 'TIMEOUT') {
            console.warn('[WARN] Building rotation blocks timed out. Cannot send fallback message without user ID.');
            // When we timeout, we don't have access to the user ID to send an ephemeral message
            // The user will need to try again
        } else if (error.code === 'slack_webapi_platform_error' && error.data?.error === 'expired_trigger_id') {
            console.warn('[WARN] Trigger ID expired while building rotation blocks. This can happen with many rotations or slow storage.');
            // When trigger expires, we can't send an ephemeral message since we don't have the user ID
            // Just log the issue and let the user try again
        } else {
            throw error;
        }
    }
}

// ─── Core Pick Logic ───────────────────────────────────────────────────────────
/**
 * Gets the next user from the rotation queue, handling cycle rotation.
 * @returns {{user: string} | null} The next user object or null if no members.
 */
function getNextUser(channel, name, cfg) {
    const members = cfg.members || [];
    if (members.length === 0) {
        console.warn(`[WARN] Rotation ${name} in ${channel} has no members.`);
        return null;
    }

    let schedule = getRotationSchedule(channel, name, members);
    if (schedule[0].length === 0) {
        console.log(`[INFO] Current cycle for ${name} is empty. Promoting next cycle.`);
        schedule.shift();
        if (schedule.length < 3) {
            schedule.push(generateShuffledCycle(members));
        }
    }
    
    const turn = schedule[0].shift();
    queueStore.setItem(channel, name, schedule);
    queueStore.save();
    return turn;
}

/**
 * Builds the Slack message blocks for a pick.
 * @returns {object[]} An array of Slack blocks.
 */
function buildPickBlocks(name, user) {
    const dateString = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    const text = `*${name}*: It's your turn, <@${user}>!\n*Date*: ${dateString}`;
    return [
        { type: 'section', text: { type: 'mrkdwn', text } },
        { type: 'actions', block_id: `dill_confirm::${name}`, elements: [
            { type: 'button', text: { type: 'plain_text', text: 'Accept' }, style: 'primary', action_id: 'accept' },
            { type: 'button', text: { type: 'plain_text', text: 'Skip' }, style: 'danger', action_id: 'skip' }
        ]}
    ];
}

/**
 * The main function to orchestrate a pick.
 */
async function startPick(channel, name) {
    const cfg = configStore.getItem(channel, name);
    const turn = getNextUser(channel, name, cfg);

    if (!turn) return; // No users in the rotation.

    const blocks = buildPickBlocks(name, turn.user);

    try {
        await slackApiCall(app.client.conversations.join, { channel });
    } catch (e) {
        console.warn(`[WARN] Could not join channel ${channel}. This is expected in DMs. Error: ${e.data.error}`);
    }
    
    try {
        const response = await slackApiCall(app.client.chat.postMessage, {
            channel,
            text: `A new rotation pick for ${name}`,
            blocks
        });

        // Persist the state for this message, so we know who it's for.
        if (cfg.timeout) {
            const expiresAt = new Date().getTime() + (cfg.timeout * 60 * 1000);
            stateStore.setItem(channel, response.ts, { name, user: turn.user, expiresAt });
        } else {
            stateStore.setItem(channel, response.ts, { name, user: turn.user });
        }
        stateStore.save();
    } catch (error) {
        console.error(`[ERROR] Failed to send pick message for ${name} in ${channel}.`, error);
    }
}

// ─── Action & View Handlers ───────────────────────────────────────────────────
app.view('dill_select', async ({ ack }) => {
    await ack();
});

app.action('create_new', async ({ ack, body, client }) => {
    await ack();
    try {
        const channel = body.view.private_metadata;
        
        // Build the view with a timeout
        const timeoutPromise = new Promise((_, reject) => {
            setTimeout(() => reject(new Error('TIMEOUT')), 1500); // 1.5 second timeout
        });
        
        const viewPromise = Promise.resolve(buildNewRotationView(channel));
        const view = await Promise.race([viewPromise, timeoutPromise]);
        
        await client.views.push({
            trigger_id: body.trigger_id,
            view
        });
    } catch (error) {
        if (error.message === 'TIMEOUT') {
            console.warn('[WARN] Building create view timed out.');
            // The view building timed out, but the action was acknowledged
        } else if (error.code === 'slack_webapi_platform_error' && error.data?.error === 'expired_trigger_id') {
            console.warn('[WARN] Trigger ID expired while building create view.');
            // The trigger expired, but the action was acknowledged
        } else {
            console.error('[ERROR] Failed to open create rotation view:', error);
        }
    }
});

app.action('edit_rotation', async ({ ack, body, client }) => {
    await ack();
    try {
        const channel = body.view.private_metadata;
        const rotationName = body.actions[0].value;
        
        // Build the view with a timeout
        const timeoutPromise = new Promise((_, reject) => {
            setTimeout(() => reject(new Error('TIMEOUT')), 1500); // 1.5 second timeout
        });
        
        const viewPromise = Promise.resolve(buildNewRotationView(channel, rotationName));
        const view = await Promise.race([viewPromise, timeoutPromise]);
        
        await client.views.push({
            trigger_id: body.trigger_id,
            view
        });
    } catch (error) {
        if (error.message === 'TIMEOUT') {
            console.warn('[WARN] Building edit view timed out.');
            // The view building timed out, but the action was acknowledged
        } else if (error.code === 'slack_webapi_platform_error' && error.data?.error === 'expired_trigger_id') {
            console.warn('[WARN] Trigger ID expired while building edit view.');
            // The trigger expired, but the action was acknowledged
        } else {
            console.error('[ERROR] Failed to open edit rotation view:', error);
        }
    }
});

app.action('delete_rotation_start', async ({ ack, body, client }) => {
    await ack();
    try {
        const channel = body.view.private_metadata;
        const rotationName = body.actions[0].value;
        await client.views.push({
            trigger_id: body.trigger_id,
            view: {
                type: 'modal',
                callback_id: 'delete_rotation_confirm',
                private_metadata: JSON.stringify({ channel, name: rotationName }),
                title: { type: 'plain_text', text: 'Confirm Deletion' },
                submit: { type: 'plain_text', text: 'Delete' },
                close: { type: 'plain_text', text: 'Cancel' },
                blocks: [{
                    type: 'section',
                    text: { type: 'mrkdwn', text: `Are you sure you want to delete the *${rotationName}* rotation?\n\nThis action cannot be undone.` }
                }]
            }
        });
    } catch (error) {
        if (error.code === 'slack_webapi_platform_error' && error.data?.error === 'expired_trigger_id') {
            console.warn('[WARN] Trigger ID expired while opening delete confirmation.');
            // The trigger expired, but the action was acknowledged
        } else {
            console.error('[ERROR] Failed to open delete confirmation view:', error);
        }
    }
});

// Handler for the 'Accept' button.
app.action('accept', async ({ ack, body, client }) => {
    await ack();

    const channelId = body.channel.id;
    const messageTs = body.message.ts;
    const responder = body.user.id;
    
    // Track acceptance event
    trackEvent('pick_accepted', { channelId, responder, messageTs });
  
    const pickState = stateStore.getItem(channelId, messageTs);
    if (!pickState) return;
    
    const { name, user } = pickState;
    const dateString = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  
    // Clean up the state so the buttons can't be used again.
    stateStore.deleteItem(channelId, messageTs);
    stateStore.save();
  
    const newText = `*${name}*: <@${user}>\n*Date*: ${dateString}\n*Status*: Accepted ✅`;
    await client.chat.update({
      channel: channelId,
      ts: messageTs,
      text: `Rotation ${name} accepted.`,
      // Remove the buttons and show the accepted status.
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: newText } }]
    });
});

// Handler for the 'Skip' button with new logic.
app.action('skip', async ({ ack, body, client }) => {
    await ack();
    
    const channelId = body.channel.id;
    const messageTs = body.message.ts;
    const responder = body.user.id;
    
    // Track skip event
    trackEvent('pick_skipped', { channelId, responder, messageTs });
  
    const pickState = stateStore.getItem(channelId, messageTs);
    if (!pickState) return;
    
    const { name, user: skippedUser } = pickState;
    const cfg = configStore.getItem(channelId, name) || {};

    // 1. Advance the queue to get the next person.
    let schedule = getRotationSchedule(channelId, name, cfg.members || []);
    schedule[0].push({ user: skippedUser, isDeferred: false }); // Put skipped user at the back
    
    if (schedule[0].length === 0) { // If the queue is now empty, get a new cycle.
        schedule.shift();
        if (schedule.length < 3) schedule.push(generateShuffledCycle(cfg.members || []));
    }
    
    const nextTurn = schedule[0].shift(); // Get the next person
    queueStore.setItem(channelId, name, schedule);
    queueStore.save();

    // 2. Post the skip reason in a thread.
    await client.chat.postMessage({
        channel: channelId,
        thread_ts: messageTs,
        text: `*${name}*: <@${responder}> skipped <@${skippedUser}>. Moving to the next person.`
    });

    // 3. Update the original message for the new user.
    const dateString = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    const newPickText = `*${name}*: <@${nextTurn.user}>!\n*Date*: ${dateString}`;
    
    await client.chat.update({
      channel: channelId,
      ts: messageTs,
      text: `A new rotation pick for ${name}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: newPickText } },
        { type: 'actions', block_id: `dill_confirm::${name}`, elements: [
            { type: 'button', text: { type: 'plain_text', text: 'Accept' }, style: 'primary', action_id: 'accept' },
            { type: 'button', text: { type: 'plain_text', text: 'Skip' }, style: 'danger', action_id: 'skip' }
        ]}
      ]
    });

    // 4. Update the state store to point this message to the new user.
    stateStore.deleteItem(channelId, messageTs);
    if (cfg.timeout) {
        const expiresAt = new Date().getTime() + (cfg.timeout * 60 * 1000);
        stateStore.setItem(channelId, messageTs, { name, user: nextTurn.user, expiresAt });
    } else {
        stateStore.setItem(channelId, messageTs, { name, user: nextTurn.user });
    }
    stateStore.save();
});

app.action('future_skip', async ({ ack, body, client }) => {
    await ack();
    try {
      let parsedValue;
      try {
        parsedValue = JSON.parse(body.actions[0].value);
      } catch (parseError) {
        console.error('[ERROR] Failed to parse future_skip action value:', parseError);
        return;
      }
      const { channel, name, index } = parsedValue;
      
      const cfg = configStore.getItem(channel, name) || {};
      const members = cfg.members || [];
      let schedule = getRotationSchedule(channel, name, members);
  
      const currentCycle = schedule[0];
      let skippedTurn;
  
      if (index < currentCycle.length) {
          skippedTurn = currentCycle.splice(index, 1)[0];
          if (index === currentCycle.length) { 
              if (schedule.length < 2) schedule.push(generateShuffledCycle(members));
              schedule[1].push({ user: skippedTurn.user, isDeferred: true });
          } else {
              currentCycle.push(skippedTurn);
          }
      } else {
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
      
      queueStore.setItem(channel, name, schedule);
      queueStore.save();
      
      // Try to update the modal view, but handle the case where it might not exist
      try {
        // Add a timeout to prevent the function from taking too long
        const timeoutPromise = new Promise((_, reject) => {
            setTimeout(() => reject(new Error('TIMEOUT')), 2000); // 2 second timeout
        });
        
        const blocksPromise = buildRotationsViewBlocks(channel);
        const newBlocks = await Promise.race([blocksPromise, timeoutPromise]);
        
        // Add a small delay to reduce concurrent update conflicts
        await new Promise(resolve => setTimeout(resolve, 100));
        
        // Try to update the view, with a retry for hash conflicts
        let retryCount = 0;
        const maxRetries = 2;
        
        while (retryCount <= maxRetries) {
          try {
            await client.views.update({
              view_id: body.view.id,
              hash: body.view.hash,
              view: {
                type: 'modal',
                callback_id: 'dill_select',
                private_metadata: channel,
                title: { type: 'plain_text', text: 'Dill Rotations' },
                close: { type: 'plain_text', text: 'Close' },
                blocks: newBlocks
              }
            });
            break; // Success, exit the retry loop
          } catch (updateError) {
            if (updateError.code === 'slack_webapi_platform_error' && updateError.data?.error === 'hash_conflict' && retryCount < maxRetries) {
              retryCount++;
              console.warn(`[WARN] Hash conflict on attempt ${retryCount}, retrying...`);
              await new Promise(resolve => setTimeout(resolve, 200 * retryCount)); // Exponential backoff
              // Update the hash from the error response for the retry
              if (updateError.data?.view?.hash) {
                body.view.hash = updateError.data.view.hash;
              }
            } else {
              throw updateError; // Re-throw if it's not a hash conflict or we've exhausted retries
            }
          }
        }
      } catch (viewError) {
        if (viewError.message === 'TIMEOUT') {
          console.warn('[WARN] Building rotation blocks timed out during skip.');
          // The view update timed out, but the change was saved
        } else if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'not_found') {
          console.warn('[WARN] Could not update modal view - it may have been closed. Skipping view update.');
          // The modal was likely closed by the user, which is fine
        } else if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'hash_conflict') {
          console.warn('[WARN] Hash conflict when updating modal view - view may have been modified by user. Skipping view update.');
          // The modal was modified by the user, which is fine
        } else {
          console.error('[ERROR] Failed to update modal view:', viewError);
          // The modal view couldn't be updated, but the change was saved
        }
      }
  
          } catch (error) {
        console.error('[ERROR] Handling future_skip action:', error);
        // Send a user-friendly error message
        try {
          let parsedValue;
          try {
            parsedValue = JSON.parse(body.actions[0].value);
          } catch (parseError) {
            console.error('[ERROR] Failed to parse action value for fallback message:', parseError);
            return;
          }
          await client.chat.postEphemeral({
            channel: parsedValue.channel,
            user: body.user.id,
            text: '❌ Sorry, there was an error processing your skip request. Please try again.'
          });
        } catch (fallbackError) {
          console.error('[ERROR] Could not send fallback error message:', fallbackError);
        }
      }
});
  
// ─── Slash Command Handlers ──────────────────────────────────────────────────
app.command('/dill', async ({ack,body,client, command})=>{
  await ack();
  const channel = body.channel_id;
  const text = (command.text || '').trim();
  const [subcommand, ...args] = text.split(' ');

  switch (subcommand.toLowerCase()) {
    case 'reset': {
        const rotationName = args.join(' ');
        if (!rotationName) {
          return client.chat.postEphemeral({channel, user: body.user_id, text: 'Please specify which rotation to reset. Usage: `/dill reset [rotation name]`'});
        }
        
        const cfg = configStore.getItem(channel, rotationName);
        if (!cfg) {
          return client.chat.postEphemeral({channel, user: body.user_id, text: `Could not find a rotation named *${rotationName}*.`});
        }
        
        const members = cfg.members || [];
        if (members.length < 2) {
          // UPDATED: Added the required 'user' field for the ephemeral message.
          return client.chat.postEphemeral({channel, user: body.user_id, text: `The *${rotationName}* rotation has too few members to reset.` });
        }
        
        const newSchedule = [generateShuffledCycle(members), generateShuffledCycle(members), generateShuffledCycle(members)];
        queueStore.setItem(channel, rotationName, newSchedule);
        queueStore.save();
        
        const newOrder = newSchedule[0].map((turn, i) => `${i+1}. <@${turn.user}>`).join('\n');
        // UPDATED: Added the required 'user' field for the ephemeral message.
        return client.chat.postEphemeral({channel, user: body.user_id, text: `✅ The queue for *${rotationName}* has been reset and randomized.\n\nNew order:\n${newOrder}`});
      }
    case 'help': {
        const allRotations = configStore.get(channel);
        const rotationNames = Object.keys(allRotations || {});
        
        let helpText = '*Dill Bot Help*\n' +
          '• `/dill`: Opens the main interactive modal to view and manage all rotations.\n' +
          '• `/dill pick [rotation-name]`: Manually triggers a pick from the specified rotation.\n' +
          '• `/dill reset [rotation-name]`: Instantly resets and randomizes the order of a rotation\'s queue.\n' +
          '• `/dill me`: Shows your next scheduled pick in rotations you belong to.\n' +
          '• `/dill status`: Shows bot status and statistics.\n' +
          '• `/dill help`: Displays this help message.';
        
        if (rotationNames.length > 0) {
          helpText += '\n\n*Available rotations in this channel:*\n' + 
            rotationNames.map(name => `• \`${name}\``).join('\n');
        }
        
        return client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: helpText
        });
      }
    case 'status': {
        const allRotations = configStore.get(channel);
        const rotationNames = Object.keys(allRotations || {});
        const totalRotations = rotationNames.length;
        const totalScheduledJobs = scheduledJobs.size;
        const cacheSize = rotationCache.size;
        
        const statusText = `*Dill Bot Status*\n` +
          `• Active rotations: ${totalRotations}\n` +
          `• Scheduled jobs: ${totalScheduledJobs}\n` +
          `• Cache entries: ${cacheSize}\n` +
          `• Uptime: ${Math.floor(process.uptime() / 60)} minutes\n` +
          `• Memory usage: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`;
        
        return client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: statusText
        });
      }
    case 'pick': {
        const rotationName = args.join(' ');
        if (!rotationName) {
          return client.chat.postEphemeral({channel, user: body.user_id, text: 'Please specify which rotation to pick from. Usage: `/dill pick [rotation name]`'});
        }

        const cfg = configStore.getItem(channel, rotationName);
        if (cfg) {
          console.log(`[INFO] Manual trigger: Starting rotation "${rotationName}" in channel ${channel}`);
          await client.chat.postEphemeral({channel, user: body.user_id, text:`Manually starting rotation *${rotationName}*...`});
          return startPick(channel, rotationName);
        } else {
          return client.chat.postEphemeral({channel, user: body.user_id, text: `Could not find a rotation named *${rotationName}*.`});
        }
      }

    case 'me': {
      const userId = body.user_id;
      const allRotations = configStore.get(channel);
      let userScheduleText = [];

      for (const name of Object.keys(allRotations)) {
        const cfg = allRotations[name];
        if (cfg.members?.includes(userId)) {
          const schedule = getRotationSchedule(channel, name, cfg.members);
          const flatQueue = schedule.flat();
          const userIndex = flatQueue.findIndex(turn => turn.user === userId);

          if (userIndex !== -1) {
            const nextOccurrences = getNextOccurrences(cfg, userIndex + 1);
            if (nextOccurrences.length > userIndex) {
              const nextDate = formatDate(nextOccurrences[userIndex]);
              userScheduleText.push(`• *${name}*: Your next turn is on *${nextDate}*`);
            }
          }
        }
      }

      const responseText = userScheduleText.length > 0
        ? `Here are your upcoming rotation duties in this channel:\n${userScheduleText.join('\n')}`
        : "You are not currently a member of any active rotations in this channel.";

      await client.chat.postEphemeral({ channel, user: userId, text: responseText });
      break;
    }

    default: {
      if (text) {
        await openNewRotationModal(client, body.trigger_id, channel, text);
      } else {
        await openSelectModal(client, body.trigger_id, channel);
      }
    }
  }
});

// ─── View Handlers ─────────────────────────────────────────────────────────────
app.view('dill_new', async ({ack,body,view,client})=>{
  const v = view.state.values;
  let parsedMetadata;
  try {
    parsedMetadata = JSON.parse(view.private_metadata);
  } catch (parseError) {
    console.error('[ERROR] Failed to parse view private_metadata:', parseError);
    return ack({
      response_action: 'errors',
      errors: { name_block: 'Invalid configuration. Please try again.' }
    });
  }
  const { channel, editingName } = parsedMetadata;

  const newName = v.name_block.name_input.value.trim();
  if (!newName) {
    return ack({
      response_action: 'errors',
      errors: { name_block: 'Rotation name cannot be empty.' }
    });
  }
  
  // Validate rotation name length and characters
  if (newName.length > 50) {
    return ack({
      response_action: 'errors',
      errors: { name_block: 'Rotation name must be 50 characters or less.' }
    });
  }
  
  if (!/^[a-zA-Z0-9\s\-_]+$/.test(newName)) {
    return ack({
      response_action: 'errors',
      errors: { name_block: 'Rotation name can only contain letters, numbers, spaces, hyphens, and underscores.' }
    });
  }

  const newMembers     = v.member_block.members_select.selected_users || [];
  const days           = v.schedule_days.days_select.selected_options?.map(o=>o.value) || [];
  const time           = v.schedule_time.time_input.selected_time;
  const frequency      = v.frequency_block.frequency_select.selected_option?.value || 'weekly';
  const tzValue        = v.schedule_tz.tz_select.selected_option?.value || 'Etc/GMT+0';
  const timeoutValue   = v.timeout_block.timeout_input.value;
  let timeout = null;
  if (timeoutValue && !isNaN(parseInt(timeoutValue))) {
    const parsedTimeout = parseInt(timeoutValue);
    // Validate timeout is reasonable (between 1 minute and 24 hours)
    if (parsedTimeout >= 1 && parsedTimeout <= 1440) {
      timeout = parsedTimeout;
    }
  }
  const summaryOpts    = v.summary_options_block.summary_options_select.selected_options.map(o => o.value);

  await ack();
  
  const oldCfg = configStore.getItem(channel, editingName);
  const oldMembers = oldCfg?.members || [];
  
  const newConfig = {
    days, time, members: newMembers,
    tz: tzValue, timeout, frequency,
    postWeeklySummary: summaryOpts.includes('postWeeklySummary'),
    summaryOnlyOnMondays: summaryOpts.includes('summaryOnlyOnMondays'),
    show_full_cycle: summaryOpts.includes('show_full_cycle'),
    startDate: oldCfg?.startDate || new Date().toISOString()
  };

  configStore.setItem(channel, newName, newConfig);
  
  // Invalidate cache for this rotation
  invalidateRotationCache(channel, newName);
  
  if (editingName) {
    if (editingName !== newName) {
        configStore.deleteItem(channel, editingName);
        queueStore.deleteItem(channel, editingName);
        invalidateRotationCache(channel, editingName);
    }

    const membersAdded = newMembers.filter(m => !oldMembers.includes(m));
    const membersRemoved = oldMembers.filter(m => !newMembers.includes(m));
    
    let schedule = getRotationSchedule(channel, newName, oldMembers);

    schedule = schedule.map(cycle => cycle.filter(turn => !membersRemoved.includes(turn.user)));

    if (membersAdded.length > 0) {
        const newTurns = membersAdded.map(user => ({ user, isDeferred: false }));
        schedule[0].push(...newTurns);
    }
    
    queueStore.setItem(channel, newName, schedule);

  } else {
    const schedule = [generateShuffledCycle(newMembers), generateShuffledCycle(newMembers), generateShuffledCycle(newMembers)];
    queueStore.setItem(channel, newName, schedule);
  }

  configStore.save();
  queueStore.save();
  
  scheduleAll();

  const newBlocks = await buildRotationsViewBlocks(channel);
    try {
        await client.views.update({
            view_id: body.view.root_view_id,
            view: {
                type: 'modal',
                callback_id: 'dill_select',
                private_metadata: channel,
                title: { type: 'plain_text', text: 'Dill Rotations' },
                close: { type: 'plain_text', text: 'Close' },
                blocks: newBlocks
            }
        });
    } catch (viewError) {
        if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'not_found') {
            console.warn('[WARN] Could not update modal view after rotation creation - it may have been closed.');
        } else if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'hash_conflict') {
            console.warn('[WARN] Hash conflict when updating modal view after rotation creation - view may have been modified by user.');
        } else {
            console.error("[ERROR] Couldn't update view:", viewError.data?.error || viewError.message);
        }
    }
});

app.view('delete_rotation_confirm', async ({ ack, view, client, body }) => {
    let parsedMetadata;
    try {
      parsedMetadata = JSON.parse(view.private_metadata);
    } catch (parseError) {
      console.error('[ERROR] Failed to parse delete confirmation metadata:', parseError);
      return ack({
        response_action: 'errors',
        errors: { name_block: 'Invalid configuration. Please try again.' }
      });
    }
    const { channel, name } = parsedMetadata;
    const rootViewId = body.view.root_view_id;

    // Acknowledge the view submission immediately
    await ack();

    configStore.deleteItem(channel, name);
    queueStore.deleteItem(channel, name);
    configStore.save();
    queueStore.save();

    const jobKey = `${channel}:${name}`;
    if (scheduledJobs.has(jobKey)) {
        const { pickJob } = scheduledJobs.get(jobKey);
        if (pickJob) pickJob.stop();
        scheduledJobs.delete(jobKey);
        console.log(`[INFO] Deleted and unscheduled job for ${name}`);
    }

    // Update the original overview modal to reflect the deletion
    try {
        const newBlocks = await buildRotationsViewBlocks(channel);
        await client.views.update({
            view_id: rootViewId,
            view: {
                type: 'modal',
                callback_id: 'dill_select',
                private_metadata: channel,
                title: { type: 'plain_text', text: 'Dill Rotations' },
                close: { type: 'plain_text', text: 'Close' },
                blocks: newBlocks
            }
        });
    } catch (viewError) {
        if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'not_found') {
            console.warn('[WARN] Could not update modal view after rotation deletion - it may have been closed.');
        } else if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'hash_conflict') {
            console.warn('[WARN] Hash conflict when updating modal view after rotation deletion - view may have been modified by user.');
        } else {
            console.error("[ERROR] Couldn't update view after deletion:", viewError.data?.error || viewError.message);
        }
    }
});

// ─── Scheduling & Background Tasks ───────────────────────────────────────────
// This Map holds all active CronJob instances, keyed by "channel:name".
// It is essential for stopping/restarting jobs when schedules are changed or deleted.
const scheduledJobs = new Map();

// Analytics tracking
const analyticsStore = new NestedStore('analytics.json');
const ANALYTICS_RETENTION_DAYS = 90; // Keep analytics for 90 days

/**
 * Track analytics event
 * @param {string} eventType The type of event
 * @param {object} data Event data
 */
function trackEvent(eventType, data) {
  const now = new Date().toISOString();
  const event = {
    timestamp: now,
    type: eventType,
    data
  };
  
  const today = new Date().toISOString().split('T')[0];
  const dailyEvents = analyticsStore.getItem('events', today) || [];
  dailyEvents.push(event);
  analyticsStore.setItem('events', today, dailyEvents);
  analyticsStore.save();
}

/**
 * Clean up old analytics data
 */
function cleanupAnalytics() {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - ANALYTICS_RETENTION_DAYS);
  
  const events = analyticsStore.get('events') || {};
  let cleaned = false;
  
  for (const date in events) {
    if (new Date(date) < cutoffDate) {
      analyticsStore.deleteItem('events', date);
      cleaned = true;
    }
  }
  
  if (cleaned) {
    analyticsStore.save();
    console.log('[INFO] Cleaned up old analytics data');
  }
}

/**
 * A DRY helper to create and start a CronJob with standardized logging.
 * @returns {CronJob | null} The created job, or null if creation failed.
 */
function createCronJob(cronExpr, tz, onTick, description) {
    try {
        const job = new CronJob(cronExpr, onTick, null, true, tz);
        console.log(`[INFO] Scheduled ${description} @ ${cronExpr} (${tz})`);
        return job;
    } catch (err) {
        console.error(`[ERROR] Scheduling ${description} failed:`, err);
        return null;
    }
}

function scheduleJob(channel, name, cfg) {
    const jobKey = `${channel}:${name}`;
    if (scheduledJobs.has(jobKey)) {
        const { pickJob, summaryJob } = scheduledJobs.get(jobKey);
        if (pickJob) pickJob.stop();
        if (summaryJob) summaryJob.stop();
        scheduledJobs.delete(jobKey);
    }
    
    let pickJob, summaryJob;
  
    if (cfg.days?.length > 0 && cfg.time && cfg.tz) {
        const [h, m] = cfg.time.split(':');
        const days = cfg.days.map(d => WEEKDAY_MAP[d]).join(',');
        const pickCronExpr = `${m} ${h} * * ${days}`;
        const rotationStartDate = new Date(cfg.startDate);
        const startWeek = getWeekNumber(rotationStartDate);
        const frequencyInterval = cfg.frequency === 'fortnightly' ? 2 : cfg.frequency === 'monthly' ? 4 : 1;
        
        const onPickTick = () => {
          const currentWeek = getWeekNumber(new Date());
          if ((currentWeek - startWeek) % frequencyInterval === 0) {
              startPick(channel, name);
          }
        };
        pickJob = createCronJob(pickCronExpr, cfg.tz, onPickTick, `PICK job for ${name}`);
    }
  
    if (cfg.postWeeklySummary && cfg.days?.length > 0 && cfg.time && cfg.tz) {
        const [h, m] = cfg.time.split(':');
        const summaryDays = cfg.summaryOnlyOnMondays ? WEEKDAY_MAP['mon'] : cfg.days.map(d => WEEKDAY_MAP[d]).join(',');
        const summaryCronExpr = `${m} ${h} * * ${summaryDays}`;
        summaryJob = createCronJob(summaryCronExpr, cfg.tz, () => postWeeklySummary(channel, name), `SUMMARY job for ${name}`);
    }

    if (pickJob || summaryJob) {
        scheduledJobs.set(jobKey, { pickJob, summaryJob });
    }
}

function scheduleAll() {
  console.log('[INFO] Initializing schedules from storage...');
  scheduledJobs.forEach(({ pickJob, summaryJob }) => {
    if (pickJob) pickJob.stop();
    if (summaryJob) summaryJob.stop();
  });
  scheduledJobs.clear();
  
  const allChannels = configStore.data || {};
  Object.keys(allChannels).forEach(channel => {
    const rotationsInChannel = allChannels[channel] || {};
    Object.keys(rotationsInChannel).forEach(name => {
      const cfg = configStore.getItem(channel, name);
      if (cfg?.days) {
        scheduleJob(channel, name, cfg);
      }
    });
  });
  
  console.log(`[INFO] Initialization complete. ${scheduledJobs.size} jobs are active.`);
}

/**
 * A background task that runs periodically to handle timed-out picks.
 * This loop is hardened to prevent a single failed timeout from crashing the process.
 */
function runTimeoutReaper() {
  const interval = setInterval(async () => {
    const now = Date.now();
    let changed = false;

    for (const channelId in stateStore.data) {
      for (const messageTs in stateStore.data[channelId]) {
        try {
            const pick = stateStore.getItem(channelId, messageTs);
            if (pick.expiresAt && pick.expiresAt < now) {
                changed = true;
                console.log(`[INFO] Pick ${messageTs} expired in ${channelId}: starting next pick`);

                await slackApiCall(app.client.chat.postMessage, {
                    channel: channelId,
                    thread_ts: messageTs,
                    text: `*${pick.name}*: <@${pick.user}> did not respond in time. Moving to the next person.`
                });
                
                await startPick(channelId, pick.name);
                stateStore.deleteItem(channelId, messageTs);
            }
        } catch (err) {
            console.error(`[ERROR] Timeout reaper failure for ${channelId}@${messageTs}:`, err);
        }
      }
    }

    if (changed) stateStore.save();
  }, 30 * 1000);
  
  // Store the interval reference for cleanup
  return interval;
}

async function postWeeklySummary(channel, name) {
    const cfg = getCachedRotation(channel, name) || {};
    const occurrences = getNextOccurrences(cfg, 5);
    const displayQueue = getRotationSchedule(channel, name, cfg.members || []).flat().slice(0, 5);
  
    let text = `*Upcoming picks for ${name}:*\n`;
    let hasDeferred = false;
    
    occurrences.forEach((date, i) => {
      if (displayQueue[i]) {
        const isDeferred = displayQueue[i].isDeferred;
        if (isDeferred) hasDeferred = true;
        text += `• ${formatDate(date)}: <@${displayQueue[i].user}>${isDeferred ? ' _(deferred)_' : ''}\n`;
      }
    });
    
    // Add helpful context
    if (hasDeferred) {
      text += '\n_Note: Some picks are deferred from previous cycles._';
    }
    
    if (displayQueue.length === 0) {
      text += '\n⚠️ _No upcoming picks scheduled. Check your rotation configuration._';
    }
  
    try {
        await slackApiCall(app.client.chat.postMessage, { channel, text });
    } catch (error) {
        console.error(`[ERROR] Failed to post weekly summary for ${name} in ${channel}.`, error);
    }
}

// ─── Start Application ─────────────────────────────────────────────────────────
let timeoutReaperInterval;
let cacheCleanupInterval;

(async()=>{
  await app.start();
  console.log('⚡️ Dill Bot is running!');
  
  scheduleAll();
  
  timeoutReaperInterval = runTimeoutReaper();
  console.log('⏰ Timeout reaper is active.');
  
  // Start cache cleanup
  cacheCleanupInterval = setInterval(cleanupCache, CACHE_CLEANUP_INTERVAL);
  console.log('🗄️ Cache cleanup is active.');
  
  // Start analytics cleanup
  setInterval(cleanupAnalytics, 24 * 60 * 60 * 1000); // Daily
  console.log('📈 Analytics cleanup is active.');
  
  // Health check endpoint (if using Express or similar)
  console.log('📊 Health check: Bot is healthy and ready');
  
  // Graceful shutdown handling
  process.on('SIGINT', async () => {
    console.log('\n🛑 Shutting down gracefully...');
    if (timeoutReaperInterval) {
      clearInterval(timeoutReaperInterval);
    }
    if (cacheCleanupInterval) {
      clearInterval(cacheCleanupInterval);
    }
    // Stop all scheduled jobs
    scheduledJobs.forEach(({ pickJob, summaryJob }) => {
      if (pickJob) pickJob.stop();
      if (summaryJob) summaryJob.stop();
    });
    await app.stop();
    process.exit(0);
  });
  
  process.on('SIGTERM', async () => {
    console.log('\n🛑 Received SIGTERM, shutting down gracefully...');
    if (timeoutReaperInterval) {
      clearInterval(timeoutReaperInterval);
    }
    if (cacheCleanupInterval) {
      clearInterval(cacheCleanupInterval);
    }
    // Stop all scheduled jobs
    scheduledJobs.forEach(({ pickJob, summaryJob }) => {
      if (pickJob) pickJob.stop();
      if (summaryJob) summaryJob.stop();
    });
    await app.stop();
    process.exit(0);
  });
})();