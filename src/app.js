/**
 * Main Dill Bot application.
 * 
 * This is the core application that orchestrates all the services and
 * handles Slack interactions. It's designed to be modular, testable,
 * and easy to understand.
 */

require('dotenv').config();

const { App, SocketModeReceiver, LogLevel } = require('@slack/bolt');
const http = require('http');

// Import our modular services and utilities
const NestedStore = require('./stores/NestedStore');
const AnalyticsService = require('./services/analyticsService');
const SchedulerService = require('./services/schedulerService');
const TimeoutService = require('./services/timeoutService');
const { 
  slackApiCall, 
  RateLimiter, 
  buildPickBlocks, 
  buildNewRotationView 
} = require('./utils/slackHelpers');
const { 
  getNextOccurrences, 
  formatDate, 
  generateTimezoneOptions 
} = require('./utils/dateHelpers');
const { 
  getNextUser, 
  handleUserSkip, 
  handleFutureSkip 
} = require('./utils/rotationHelpers');

// Import configuration
const config = require('../config');

/**
 * Main Dill Bot application class.
 * 
 * This class orchestrates all the bot's functionality including:
 * - Slack event handling
 * - Rotation management
 * - Scheduling
 * - Timeout management
 * - Analytics tracking
 */
class DillBot {
  /**
   * Creates a new DillBot instance.
   */
  constructor() {
    // Store configuration
    this.config = config;
    
    // Initialize data stores
    this.configStore = new NestedStore('configs.json');
    this.queueStore = new NestedStore('rotations.json');
    this.stateStore = new NestedStore('activestate.json');
    
    // Initialize services
    this.analyticsService = new AnalyticsService(config.ANALYTICS_RETENTION_DAYS);
    this.schedulerService = new SchedulerService();
    this.timeoutService = new TimeoutService(
      this.stateStore, 
      this.handlePickTimeout.bind(this)
    );
    
    // Initialize rate limiter
    this.rateLimiter = new RateLimiter(
      config.RATE_LIMIT_WINDOW, 
      config.RATE_LIMIT_MAX_ACTIONS
    );
    
    // Initialize Slack app
    this.initializeSlackApp();
    
    // Generate timezone options once
    this.timezoneOptions = generateTimezoneOptions();
  }

  /**
   * Initializes the Slack Bolt app with all event handlers.
   */
  initializeSlackApp() {
    const socketReceiver = new SocketModeReceiver({
      appToken: process.env.SLACK_APP_TOKEN,
      logLevel: LogLevel.WARN,
    });

    this.app = new App({
      token: process.env.SLACK_BOT_TOKEN,
      signingSecret: process.env.SLACK_SIGNING_SECRET,
      receiver: socketReceiver,
      logLevel: LogLevel.INFO,
    });

    // Set up all event handlers
    this.setupEventHandlers();
  }

  /**
   * Sets up all Slack event handlers.
   */
  setupEventHandlers() {
    // Import action handlers
    const ActionHandlers = require('./handlers/actionHandlers');
    this.actionHandlers = new ActionHandlers(this);
    
    // Slash command handler
    this.app.command('/dill', this.handleSlashCommand.bind(this));
    
    // View submission handlers
    this.app.view('dill_select', this.actionHandlers.handleViewSubmission.bind(this.actionHandlers));
    this.app.view('dill_new', this.actionHandlers.handleRotationFormSubmission.bind(this.actionHandlers));
    this.app.view('delete_rotation_confirm', this.actionHandlers.handleDeleteConfirmation.bind(this.actionHandlers));
    
    // Action handlers
    this.app.action('create_new', this.actionHandlers.handleCreateNewAction.bind(this.actionHandlers));
    this.app.action('edit_rotation', this.actionHandlers.handleEditRotationAction.bind(this.actionHandlers));
    this.app.action('delete_rotation_start', this.actionHandlers.handleDeleteStartAction.bind(this.actionHandlers));
    this.app.action('accept', this.actionHandlers.handleAcceptAction.bind(this.actionHandlers));
    this.app.action('skip', this.actionHandlers.handleSkipAction.bind(this.actionHandlers));
    this.app.action('future_skip', this.actionHandlers.handleFutureSkipAction.bind(this.actionHandlers));
  }

  /**
   * Handles the main slash command with subcommands.
   */
  async handleSlashCommand({ ack, body, client, command }) {
    await ack();
    
    const channel = body.channel_id;
    const text = (command.text || '').trim();
    const [subcommand, ...args] = text.split(' ');

    switch (subcommand.toLowerCase()) {
      case 'reset':
        await this.handleResetCommand(client, body, channel, args);
        break;
      case 'help':
        await this.handleHelpCommand(client, body, channel);
        break;
      case 'status':
        await this.handleStatusCommand(client, body, channel);
        break;
      case 'pick':
        await this.handlePickCommand(client, body, channel, args);
        break;
      case 'me':
        await this.handleMeCommand(client, body, channel);
        break;
      default:
        if (text) {
          await this.openNewRotationModal(client, body.trigger_id, channel, text);
        } else {
          await this.openSelectModal(client, body.trigger_id, channel);
        }
    }
  }

  /**
   * Handles the reset command for a rotation.
   */
  async handleResetCommand(client, body, channel, args) {
    const rotationName = args.join(' ');
    if (!rotationName) {
      return client.chat.postEphemeral({
        channel, 
        user: body.user_id, 
        text: 'Please specify which rotation to reset. Usage: `/dill reset [rotation name]`'
      });
    }
    
    const cfg = this.configStore.getItem(channel, rotationName);
    if (!cfg) {
      return client.chat.postEphemeral({
        channel, 
        user: body.user_id, 
        text: `Could not find a rotation named *${rotationName}*.`
      });
    }
    
    const members = cfg.members || [];
    if (members.length < 2) {
      return client.chat.postEphemeral({
        channel, 
        user: body.user_id, 
        text: `The *${rotationName}* rotation has too few members to reset.`
      });
    }
    
    // Reset the rotation schedule
    const { generateShuffledCycle } = require('./utils/rotationHelpers');
    const newSchedule = [
      generateShuffledCycle(members),
      generateShuffledCycle(members),
      generateShuffledCycle(members)
    ];
    
    this.queueStore.setItem(channel, rotationName, newSchedule);
    this.queueStore.save();
    
    const newOrder = newSchedule[0].map((turn, i) => `${i+1}. <@${turn.user}>`).join('\n');
    return client.chat.postEphemeral({
      channel, 
      user: body.user_id, 
      text: `✅ The queue for *${rotationName}* has been reset and randomized.\n\nNew order:\n${newOrder}`
    });
  }

  /**
   * Handles the help command.
   */
  async handleHelpCommand(client, body, channel) {
    const allRotations = this.configStore.get(channel);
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

  /**
   * Handles the status command.
   */
  async handleStatusCommand(client, body, channel) {
    const allRotations = this.configStore.get(channel);
    const rotationNames = Object.keys(allRotations || {});
    const totalRotations = rotationNames.length;
    const totalScheduledJobs = this.schedulerService.getActiveJobCount();
    
    const statusText = `*Dill Bot Status*\n` +
      `• Active rotations: ${totalRotations}\n` +
      `• Scheduled jobs: ${totalScheduledJobs}\n` +
      `• Uptime: ${Math.floor(process.uptime() / 60)} minutes\n` +
      `• Memory usage: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`;
    
    return client.chat.postEphemeral({
      channel,
      user: body.user_id,
      text: statusText
    });
  }

  /**
   * Handles the pick command.
   */
  async handlePickCommand(client, body, channel, args) {
    const rotationName = args.join(' ');
    if (!rotationName) {
      return client.chat.postEphemeral({
        channel, 
        user: body.user_id, 
        text: 'Please specify which rotation to pick from. Usage: `/dill pick [rotation name]`'
      });
    }

    const cfg = this.configStore.getItem(channel, rotationName);
    if (cfg) {
      // Check if a pick was already accepted for this rotation today
      const today = new Date();
      const todayISO = today.toISOString().split('T')[0];
      const events = this.analyticsService.analyticsStore.getItem('events', todayISO) || [];
      let acceptedToday = false;
      
      // Find if a pick for today was accepted for this rotation
      for (const e of events) {
        if (e.type === 'pick_accepted' && e.data.channelId === channel && e.data.name === rotationName) {
          acceptedToday = true;
          break;
        }
      }
      
      if (acceptedToday) {
        return client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: `:warning: A pick for rotation *${rotationName}* was already accepted today. You cannot trigger another pick for the same rotation on the same day.`
        });
      }

      // Determine if today is a scheduled day
      const weekdayMap = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
      const todayDay = weekdayMap[today.getDay()];
      if (!cfg.days.includes(todayDay)) {
        await client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: `:warning: You are manually triggering a pick on a non-scheduled day (*${todayDay}*). The queue will advance and the next pick will be for the next scheduled day. If this was not intended, consider waiting until a scheduled day.`
        });
      } else {
        await client.chat.postEphemeral({
          channel, 
          user: body.user_id, 
          text: `Manually starting rotation *${rotationName}*...`
        });
      }
      return this.startPick(channel, rotationName, today);
    } else {
      return client.chat.postEphemeral({
        channel, 
        user: body.user_id, 
        text: `Could not find a rotation named *${rotationName}*.`
      });
    }
  }

  /**
   * Handles the me command to show user's upcoming picks.
   */
  async handleMeCommand(client, body, channel) {
    const userId = body.user_id;
    const allRotations = this.configStore.get(channel);
    let userScheduleText = [];

    for (const name of Object.keys(allRotations)) {
      const cfg = allRotations[name];
      if (cfg.members?.includes(userId)) {
        const schedule = this.getRotationSchedule(channel, name, cfg.members);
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
  }

  /**
   * Opens the main rotation selection modal.
   */
  async openSelectModal(client, trigger_id, channel) {
    try {
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('TIMEOUT')), 2000);
      });
      
      const blocksPromise = this.buildRotationsViewBlocks(channel);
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
        console.warn('[WARN] Building rotation blocks timed out.');
      } else if (error.code === 'slack_webapi_platform_error' && error.data?.error === 'expired_trigger_id') {
        console.warn('[WARN] Trigger ID expired while building rotation blocks.');
      } else {
        throw error;
      }
    }
  }

  /**
   * Opens the new rotation creation modal.
   */
  async openNewRotationModal(client, trigger_id, channel, preName = '') {
    const existingConfig = preName ? this.configStore.getItem(channel, preName) : null;
    const view = buildNewRotationView(channel, preName, existingConfig, this.timezoneOptions);
    
    await client.views.open({
      trigger_id,
      view
    });
  }

  /**
   * Builds the new rotation view for the action handlers.
   */
  buildNewRotationView(channel, preName = '') {
    const existingConfig = preName ? this.configStore.getItem(channel, preName) : null;
    return buildNewRotationView(channel, preName, existingConfig, this.timezoneOptions);
  }

  /**
   * Builds the rotation overview blocks for the main modal.
   */
  async buildRotationsViewBlocks(channel) {
    const channelConfig = this.configStore.get(channel);
    const rotations = Object.keys(channelConfig);
    const blocks = [];

    const validRotations = rotations.filter(r => {
      const cfg = channelConfig[r];
      return typeof cfg === 'object' && cfg !== null && Array.isArray(cfg.days);
    });

    if (validRotations.length > 0) {
      blocks.push({ type: 'header', text: { type: 'plain_text', text: 'Existing rotations' } });
      blocks.push({ type: 'context', elements: [{type: 'mrkdwn', text: '_The order/date may change with Skips._'}]});

      for (const name of validRotations) {
        const cfg = channelConfig[name];
        const members = cfg.members || [];
        const schedule = this.getRotationSchedule(channel, name, members);
        // Calculate the number of picks to show: all users in current + next cycle if show_full_cycle
        let displayCount;
        if (cfg.show_full_cycle) {
          const currentCycleLength = schedule[0]?.length || 0;
          const nextCycleLength = schedule[1]?.length || 0;
          displayCount = currentCycleLength + nextCycleLength;
        } else {
          displayCount = config.MAX_DISPLAY_ITEMS;
        }

        blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${name}*` } });

        if (cfg.days?.length > 0 && cfg.time && cfg.tz && members.length > 0) {
          try {
            const maxDisplayCount = cfg.show_full_cycle ? 
              Math.min(displayCount, config.MAX_DISPLAY_ITEMS_FULL_CYCLE) : 
              Math.min(displayCount, config.MAX_DISPLAY_ITEMS);
            
            const analytics = this.analyticsService;
            const today = new Date();
            const todayStr = today.toDateString();
            const todayISO = today.toISOString().split('T')[0];
            const events = analytics.analyticsStore.getItem('events', todayISO) || [];
            let acceptedTodayUser = null;
            let acceptedTodayName = null;
            let acceptedToday = false;
            // Find if a pick for today was accepted for this rotation
            for (const e of events) {
              if (e.type === 'pick_accepted' && e.data.channelId === channel && e.data.name === name) {
                acceptedTodayUser = e.data.user;
                acceptedTodayName = name;
                acceptedToday = true;
                break;
              }
            }
            // When show_full_cycle is enabled, always generate enough future dates to match the number of users in both cycles
            let occurrences;
            if (cfg.show_full_cycle) {
              // If today's pick was accepted, show it first and then start from today (not tomorrow)
              if (acceptedToday) {
                const acceptedUser = acceptedTodayUser;
                const acceptedDate = new Date(today);
                const formattedDate = formatDate(acceptedDate);
                let userText = `<@${acceptedUser}>`;
                let statusText = '   :white_check_mark:';
                blocks.push({
                  type: 'section',
                  text: { type: 'mrkdwn', text: `• ${formattedDate}: ${userText}${statusText}` }
                  // No accessory: do not show Skip button for accepted pick
                });
              }
              
              // For each cycle (current, next), pair each user with the next available date
              let occurrences = [];
              let displayQueue = [];
              // If today's pick was accepted, start from today (not tomorrow) to avoid skipping an extra day
              let dateCursor = acceptedToday ? new Date(today) : new Date();
              let tries = 0;
              // Gather users for current and next cycle
              const cycles = [schedule[0] || [], schedule[1] || []];
              for (let c = 0; c < cycles.length; c++) {
                const cycle = cycles[c];
                if (cycle.length === 0) continue;
                for (let u = 0; u < cycle.length; u++) {
                  // Skip the accepted user if today's pick was accepted
                  if (acceptedToday && cycle[u].user === acceptedTodayUser) {
                    continue;
                  }
                  // Find the next available date
                  let found = false;
                  while (!found && tries < 365) { // limit to 1 year lookahead
                    const next = getNextOccurrences(cfg, 1, dateCursor);
                    if (next.length > 0) {
                      const nextDate = next[0];
                      // Only add if not already present (avoid duplicates)
                      if (!occurrences.some(d => d.toDateString() === nextDate.toDateString())) {
                        occurrences.push(nextDate);
                        displayQueue.push({ turn: cycle[u], cycleIndex: c });
                        found = true;
                        // Move cursor to the day after the found date
                        dateCursor = new Date(nextDate.getTime() + 24*60*60*1000);
                      } else {
                        // If duplicate, move cursor forward
                        dateCursor = new Date(nextDate.getTime() + 24*60*60*1000);
                      }
                    } else {
                      dateCursor.setDate(dateCursor.getDate() + 1);
                    }
                    tries++;
                  }
                }
              }
              // Render the picks, with a divider between cycles
              let currentCycleLength = cycles[0].length;
              for (let i = 0; i < occurrences.length && i < displayQueue.length; i++) {
                const { turn, cycleIndex } = displayQueue[i];
                const date = occurrences[i];
                const formattedDate = formatDate(date);
                let userText = `<@${turn.user}>`;
                if (turn.isDeferred) userText += ' _(deferred)_';
                let statusText = '';
                blocks.push({
                  type: 'section',
                  text: { type: 'mrkdwn', text: `• ${formattedDate}: ${userText}${statusText}` },
                  accessory: {
                    type: 'button',
                    text: { type: 'plain_text', text: 'Skip', emoji: true },
                    action_id: 'future_skip',
                    value: JSON.stringify({ channel, name, user: turn.user, index: i })
                  }
                });
                // Divider between cycles
                if (i === currentCycleLength - 1 && i < occurrences.length - 1) {
                  blocks.push({ type: 'divider' });
                }
              }
              // Always add Edit/Delete buttons and divider, even for show_full_cycle
              blocks.push({
                type: 'actions',
                elements: [
                  { type: 'button', text: { type: 'plain_text', text: 'Edit' }, action_id: 'edit_rotation', value: name },
                  { type: 'button', text: { type: 'plain_text', text: 'Delete' }, action_id: 'delete_rotation_start', value: name, style: 'danger' }
                ]
              });
              blocks.push({ type: 'divider' });
              continue; // Skip the rest of the default logic for show_full_cycle
            } else {
              const maxDisplayCount = Math.min(displayCount, config.MAX_DISPLAY_ITEMS);
              // If today's pick was accepted, start from today (not tomorrow) to avoid skipping an extra day
              const startDate = acceptedToday ? today : null;
              occurrences = getNextOccurrences(cfg, maxDisplayCount, startDate);
            }
            let displayQueue = schedule.flat();
            // Debug logging
            console.log(`[DEBUG] Rotation: ${name}`);
            console.log(`[DEBUG] AcceptedToday:`, acceptedToday, 'User:', acceptedTodayUser, 'Name:', acceptedTodayName);
            console.log(`[DEBUG] displayQueue:`, displayQueue.map(u => u.user));
            // Extra debug logging for accepted pick logic
            console.log(`[DEBUG] All analytics events for today (${todayISO}):`, JSON.stringify(events, null, 2));
            console.log(`[DEBUG] acceptedToday:`, acceptedToday);
            console.log(`[DEBUG] acceptedTodayUser:`, acceptedTodayUser);
            console.log(`[DEBUG] acceptedTodayName:`, acceptedTodayName);
            console.log(`[DEBUG] occurrences[0]:`, occurrences[0] ? occurrences[0].toString() : 'undefined');
            console.log(`[DEBUG] todayStr:`, todayStr);
            // If today's pick was accepted, always show the accepted user for today as the first row
            if (acceptedToday) {
              const acceptedUser = acceptedTodayUser;
              const acceptedDate = new Date(today);
              const formattedDate = formatDate(acceptedDate);
              let userText = `<@${acceptedUser}>`;
              let statusText = '   :white_check_mark:';
              blocks.push({
                type: 'section',
                text: { type: 'mrkdwn', text: `• ${formattedDate}: ${userText}${statusText}` }
                // No accessory: do not show Skip button for accepted pick
              });
              // Remove the accepted user from displayQueue wherever they are (not just at the front)
              displayQueue = displayQueue.filter(turn => turn.user !== acceptedUser);
            }
            // Now pair the rest as usual
            for (let i = 0; i < maxDisplayCount && i < occurrences.length && i < displayQueue.length; i++) {
              const turn = displayQueue[i];
              const date = occurrences[i];
              const formattedDate = formatDate(date);
              let userText = `<@${turn.user}>`;
              if (turn.isDeferred) userText += ' _(deferred)_';
              let statusText = '';
              blocks.push({
                type: 'section',
                text: { type: 'mrkdwn', text: `• ${formattedDate}: ${userText}${statusText}` },
                accessory: {
                  type: 'button',
                  text: { type: 'plain_text', text: 'Skip', emoji: true },
                  action_id: 'future_skip',
                  value: JSON.stringify({ channel, name, user: turn.user, index: i })
                }
              });
              const currentCycleLength = schedule[0].length;
              if (i === currentCycleLength - 1 && i < maxDisplayCount - 1) {
                blocks.push({ type: 'divider' });
              }
            }
            // Always add Edit/Delete buttons and divider, even for show_full_cycle
            blocks.push({
              type: 'actions',
              elements: [
                { type: 'button', text: { type: 'plain_text', text: 'Edit' }, action_id: 'edit_rotation', value: name },
                { type: 'button', text: { type: 'plain_text', text: 'Delete' }, action_id: 'delete_rotation_start', value: name, style: 'danger' }
              ]
            });
            blocks.push({ type: 'divider' });
          } catch (error) {
            console.error(`Error calculating next dates for "${name}":`, error);
            blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_Could not calculate schedule._' } });
          }
        } else if (members.length === 0) {
          blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_This rotation has no members._' } });
        } else {
          blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_Rotation is missing a schedule (days, time, or timezone)._' } });
        }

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

    // Before returning blocks, log the final blocks
    console.log(`[DEBUG] Final blocks for all rotations:`, JSON.stringify(blocks, null, 2));
    return blocks;
  }

  /**
   * Starts a rotation pick.
   */
  async startPick(channel, name, pickDateOverride = null) {
    // Check if a pick was already accepted for this rotation today
    const today = new Date();
    const todayISO = today.toISOString().split('T')[0];
    const events = this.analyticsService.analyticsStore.getItem('events', todayISO) || [];
    let acceptedToday = false;
    
    // Find if a pick for today was accepted for this rotation
    for (const e of events) {
      if (e.type === 'pick_accepted' && e.data.channelId === channel && e.data.name === name) {
        acceptedToday = true;
        break;
      }
    }
    
    if (acceptedToday) {
      console.log(`[INFO] Skipping pick for ${name} in ${channel} - pick already accepted today`);
      return;
    }

    const cfg = this.configStore.getItem(channel, name);
    const turn = getNextUser(this.queueStore, channel, name, cfg);

    if (!turn) return; // No users in the rotation.

    // Use the provided pickDateOverride or default to now
    const pickDate = pickDateOverride || new Date();
    const dateString = pickDate.toLocaleDateString('en-US', { 
      weekday: 'long', 
      month: 'long', 
      day: 'numeric' 
    });
    const blocks = [
      { 
        type: 'section', 
        text: { type: 'mrkdwn', text: `*${name}*: It's your turn, <@${turn.user}>!\n*Date*: ${dateString}` }
      },
      { 
        type: 'actions', 
        block_id: `dill_confirm::${name}`, 
        elements: [
          { type: 'button', text: { type: 'plain_text', text: 'Accept' }, style: 'primary', action_id: 'accept' },
          { type: 'button', text: { type: 'plain_text', text: 'Skip' }, style: 'danger', action_id: 'skip' }
        ]
      }
    ];

    try {
      await this.app.client.conversations.join({ channel });
    } catch (e) {
      console.warn(`[WARN] Could not join channel ${channel}. This is expected in DMs. Error: ${e.data?.error || e.message}`);
    }
    
    try {
      const response = await slackApiCall(this.app.client.chat.postMessage, {
        channel,
        text: `A new rotation pick for ${name}`,
        blocks
      });

      // Set timeout for this pick if configured
      this.timeoutService.setTimeoutForPick(
        channel, 
        response.ts, 
        { name, user: turn.user }, 
        cfg.timeout
      );
    } catch (error) {
      console.error(`[ERROR] Failed to send pick message for ${name} in ${channel}.`, error);
    }
  }

  /**
   * Handles pick timeout by moving to the next person.
   */
  async handlePickTimeout(channelId, messageTs, pick) {
    try {
      // 1. Post the timeout notice in the thread
      await slackApiCall(this.app.client.chat.postMessage, {
        channel: channelId,
        thread_ts: messageTs,
        text: `*${pick.name}*: <@${pick.user}> did not respond in time. Moving to the next person.`
      });

      // 2. Advance the queue (get next user)
      const cfg = this.configStore.getItem(channelId, pick.name) || {};
      const nextTurn = require('./utils/rotationHelpers').handleUserSkip(
        this.queueStore,
        channelId,
        pick.name,
        pick.user,
        cfg
      );

      // 3. Update the original message for the new user
      const dateString = new Date().toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric'
      });
      const newPickText = `*${pick.name}*: <@${nextTurn.user}>!\n*Date*: ${dateString}`;

      await slackApiCall(this.app.client.chat.update, {
        channel: channelId,
        ts: messageTs,
        text: `A new rotation pick for ${pick.name}`,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: newPickText } },
          { type: 'actions', block_id: `dill_confirm::${pick.name}`, elements: [
            { type: 'button', text: { type: 'plain_text', text: 'Accept' }, style: 'primary', action_id: 'accept' },
            { type: 'button', text: { type: 'plain_text', text: 'Skip' }, style: 'danger', action_id: 'skip' }
          ]}
        ]
      });

      // 4. Update the state store to point this message to the new user
      this.timeoutService.setTimeoutForPick(
        channelId,
        messageTs,
        { name: pick.name, user: nextTurn.user },
        cfg.timeout
      );
    } catch (error) {
      console.error(`[ERROR] Failed to handle timeout for ${pick.name}:`, error);
    }
  }

  /**
   * Gets rotation schedule with proper error handling.
   */
  getRotationSchedule(channel, name, members) {
    const { getRotationSchedule } = require('./utils/rotationHelpers');
    return getRotationSchedule(this.queueStore, channel, name, members);
  }

  /**
   * Cleans up all data associated with a rotation when it's deleted.
   * This includes configuration, queue data, scheduled jobs, analytics events,
   * and timeout state data.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} name - The rotation name
   */
  cleanupRotationData(channel, name) {
    console.log(`[INFO] Cleaning up all data for rotation "${name}" in channel ${channel}`);
    
    // 1. Delete configuration and queue data
    this.configStore.deleteItem(channel, name);
    this.queueStore.deleteItem(channel, name);
    this.configStore.save();
    this.queueStore.save();
    
    // 2. Stop the scheduled job
    this.schedulerService.stopJob(channel, name);
    
    // 3. Clean up analytics data for this rotation
    this.cleanupRotationAnalytics(channel, name);
    
    // 4. Clean up timeout state data for this rotation
    this.cleanupRotationTimeouts(channel, name);
    
    console.log(`[INFO] Completed cleanup for rotation "${name}" in channel ${channel}`);
  }

  /**
   * Removes all analytics events related to a specific rotation.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} name - The rotation name
   */
  cleanupRotationAnalytics(channel, name) {
    const events = this.analyticsService.analyticsStore.get('events') || {};
    let cleaned = false;
    
    for (const date in events) {
      const dailyEvents = events[date];
      if (Array.isArray(dailyEvents)) {
        // Filter out events related to this rotation
        const filteredEvents = dailyEvents.filter(event => {
          // Keep events that are not related to this rotation
          return !(event.data && 
                   event.data.channelId === channel && 
                   event.data.name === name);
        });
        
        // If we removed any events, update the store
        if (filteredEvents.length !== dailyEvents.length) {
          if (filteredEvents.length === 0) {
            // If no events left for this date, remove the entire date entry
            this.analyticsService.analyticsStore.deleteItem('events', date);
          } else {
            // Update with filtered events
            this.analyticsService.analyticsStore.setItem('events', date, filteredEvents);
          }
          cleaned = true;
        }
      }
    }
    
    if (cleaned) {
      this.analyticsService.analyticsStore.save();
      console.log(`[INFO] Cleaned up analytics data for rotation "${name}" in channel ${channel}`);
    }
  }

  /**
   * Removes all timeout state data related to a specific rotation.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} name - The rotation name
   */
  cleanupRotationTimeouts(channel, name) {
    const stateData = this.stateStore.data || {};
    let cleaned = false;
    
    // Check if this channel has any timeout data
    if (stateData[channel]) {
      for (const messageTs in stateData[channel]) {
        const pickData = stateData[channel][messageTs];
        // Remove timeout data for this specific rotation
        if (pickData && pickData.name === name) {
          this.stateStore.deleteItem(channel, messageTs);
          cleaned = true;
        }
      }
    }
    
    if (cleaned) {
      this.stateStore.save();
      console.log(`[INFO] Cleaned up timeout data for rotation "${name}" in channel ${channel}`);
    }
  }

  /**
   * Renames all data associated with a rotation when its name is changed.
   * This preserves all historical data but updates the rotation name.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} oldName - The old rotation name
   * @param {string} newName - The new rotation name
   */
  renameRotationData(channel, oldName, newName) {
    console.log(`[INFO] Renaming rotation data from "${oldName}" to "${newName}" in channel ${channel}`);
    
    // 1. Rename configuration and queue data
    const oldConfig = this.configStore.getItem(channel, oldName);
    const oldQueue = this.queueStore.getItem(channel, oldName);
    
    if (oldConfig) {
      this.configStore.setItem(channel, newName, oldConfig);
      this.configStore.deleteItem(channel, oldName);
    }
    
    if (oldQueue) {
      this.queueStore.setItem(channel, newName, oldQueue);
      this.queueStore.deleteItem(channel, oldName);
    }
    
    this.configStore.save();
    this.queueStore.save();
    
    // 2. Stop the old scheduled job and create a new one
    this.schedulerService.stopJob(channel, oldName);
    
    // 3. Update analytics data to use the new rotation name
    this.renameRotationAnalytics(channel, oldName, newName);
    
    // 4. Update timeout state data to use the new rotation name
    this.renameRotationTimeouts(channel, oldName, newName);
    
    console.log(`[INFO] Completed renaming rotation data from "${oldName}" to "${newName}" in channel ${channel}`);
  }

  /**
   * Updates all analytics events to use the new rotation name.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} oldName - The old rotation name
   * @param {string} newName - The new rotation name
   */
  renameRotationAnalytics(channel, oldName, newName) {
    const events = this.analyticsService.analyticsStore.get('events') || {};
    let updated = false;
    
    for (const date in events) {
      const dailyEvents = events[date];
      if (Array.isArray(dailyEvents)) {
        // Update events related to this rotation
        const updatedEvents = dailyEvents.map(event => {
          if (event.data && 
              event.data.channelId === channel && 
              event.data.name === oldName) {
            // Create a new event object with the updated name
            return {
              ...event,
              data: {
                ...event.data,
                name: newName
              }
            };
          }
          return event;
        });
        
        // Check if any events were updated
        if (JSON.stringify(updatedEvents) !== JSON.stringify(dailyEvents)) {
          this.analyticsService.analyticsStore.setItem('events', date, updatedEvents);
          updated = true;
        }
      }
    }
    
    if (updated) {
      this.analyticsService.analyticsStore.save();
      console.log(`[INFO] Updated analytics data for rotation rename from "${oldName}" to "${newName}" in channel ${channel}`);
    }
  }

  /**
   * Updates all timeout state data to use the new rotation name.
   * 
   * @param {string} channel - The Slack channel ID
   * @param {string} oldName - The old rotation name
   * @param {string} newName - The new rotation name
   */
  renameRotationTimeouts(channel, oldName, newName) {
    const stateData = this.stateStore.data || {};
    let updated = false;
    
    // Check if this channel has any timeout data
    if (stateData[channel]) {
      for (const messageTs in stateData[channel]) {
        const pickData = stateData[channel][messageTs];
        // Update timeout data for this specific rotation
        if (pickData && pickData.name === oldName) {
          pickData.name = newName;
          this.stateStore.setItem(channel, messageTs, pickData);
          updated = true;
        }
      }
    }
    
    if (updated) {
      this.stateStore.save();
      console.log(`[INFO] Updated timeout data for rotation rename from "${oldName}" to "${newName}" in channel ${channel}`);
    }
  }

  /**
   * Schedules all rotations from storage.
   */
  scheduleAll() {
    console.log('[INFO] Initializing schedules from storage...');
    this.schedulerService.stopAllJobs();
    
    const allChannels = this.configStore.data || {};
    Object.keys(allChannels).forEach(channel => {
      const rotationsInChannel = allChannels[channel] || {};
      Object.keys(rotationsInChannel).forEach(name => {
        const cfg = this.configStore.getItem(channel, name);
        if (cfg?.days) {
          this.schedulerService.scheduleJob(channel, name, cfg, this.startPick.bind(this));
        }
      });
    });
    
    console.log(`[INFO] Initialization complete. ${this.schedulerService.getActiveJobCount()} jobs are active.`);
  }

  /**
   * Starts the bot and all background services.
   */
  async start() {
    // Start the Slack app
    await this.app.start();
    console.log('⚡️ Dill Bot is running!');
    
    // Start HTTP server for Heroku compatibility
    this.startHttpServer();
    
    this.scheduleAll();
    this.timeoutService.startTimeoutReaper();
    
    // Start analytics cleanup
    setInterval(() => this.analyticsService.cleanupAnalytics(), 24 * 60 * 60 * 1000); // Daily
    console.log('📈 Analytics cleanup is active.');
    
    // Log startup information
    const activeJobs = this.schedulerService.getActiveJobCount();
    const memoryUsage = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    console.log(`📊 Health check: Bot is healthy and ready`);
    console.log(`📊 Active scheduled jobs: ${activeJobs}`);
    console.log(`📊 Memory usage: ${memoryUsage}MB`);
    
    // Set up graceful shutdown
    this.setupGracefulShutdown();
  }

  /**
   * Starts an HTTP server to satisfy Heroku's PORT binding requirement.
   * This server provides a simple health check endpoint.
   */
  startHttpServer() {
    const port = process.env.PORT || 3000;
    
    const server = http.createServer((req, res) => {
      // Set CORS headers
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
      }
      
      if (req.url === '/health' || req.url === '/') {
        const activeJobs = this.schedulerService.getActiveJobCount();
        const memoryUsage = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'healthy',
          service: 'dill-bot',
          timestamp: new Date().toISOString(),
          uptime: process.uptime(),
          memory: `${memoryUsage}MB`,
          activeJobs: activeJobs,
          message: 'Dill Bot is running and healthy!'
        }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
    });
    
    server.listen(port, () => {
      console.log(`🌐 HTTP server listening on port ${port}`);
      console.log(`🔗 Health check available at http://localhost:${port}/health`);
    });
    
    // Store server reference for graceful shutdown
    this.httpServer = server;
  }

  /**
   * Sets up graceful shutdown handlers.
   */
  setupGracefulShutdown() {
    const shutdown = async (signal) => {
      console.log(`\n🛑 Received ${signal}, shutting down gracefully...`);
      this.timeoutService.stopTimeoutReaper();
      this.schedulerService.stopAllJobs();
      
      // Close HTTP server if it exists
      if (this.httpServer) {
        this.httpServer.close(() => {
          console.log('🌐 HTTP server closed');
        });
      }
      
      await this.app.stop();
      process.exit(0);
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }
}

module.exports = DillBot; 