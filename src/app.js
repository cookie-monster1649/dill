/**
 * Main Dill Bot application.
 * 
 * This is the core application that orchestrates all the services and
 * handles Slack interactions. It's designed to be modular, testable,
 * and easy to understand.
 *
 * TIP: For production, run this bot with a process manager (PM2, systemd, Docker, etc.)
 * to ensure automatic restarts and crash notifications.
 */

require('dotenv').config();

const { App, SocketModeReceiver, LogLevel } = require('@slack/bolt');
const http = require('http');

// Import our modular services and utilities
const NestedStore = require('./stores/NestedStore');
const AnalyticsService = require('./services/analyticsService');
const SchedulerService = require('./services/schedulerService');
const TimeoutService = require('./services/timeoutService');
const PersistentStorageService = require('./services/persistentStorageService');
const { 
  slackApiCall, 
  RateLimiter, 
  buildPickBlocks, 
  buildNewRotationView 
} = require('./utils/slackHelpers');
const { 
  getNextOccurrences, 
  formatDate, 
  generateTimezoneOptions, 
  formatDateTz, 
  getIsoDateTz 
} = require('./utils/dateHelpers');
const { 
  getNextUser, 
  handleUserSkip, 
  handleFutureSkip, 
  peekNextUser 
} = require('./utils/rotationHelpers');
const { getUserNextPickDate } = require('./utils/meCommandHelpers');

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
 * - Persistent storage via Slack channels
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
    
    // Initialize persistent storage service (will be set up after Slack client is ready)
    this.persistentStorageService = null;
  }

  /**
   * Initializes the Slack Bolt app with all event handlers.
   */
  initializeSlackApp() {
    const socketReceiver = new SocketModeReceiver({
      appToken: process.env.SLACK_APP_TOKEN,
      logLevel: LogLevel.DEBUG, // Set to DEBUG for verbose logging
      // Add connection timeout and retry settings
      connectionTimeout: 30000, // 30 seconds
      maxReconnectionAttempts: 10,
      reconnectionBackoff: 1000, // Start with 1 second
    });

    // Add error handling for socket mode connection issues
    socketReceiver.client.on('unable_to_socket_mode_start', async () => {
      console.error('[ERROR] Unable to start Socket Mode client');
      process.exit(1);
    });

    socketReceiver.client.on('unable_to_send_socket_request', async (error) => {
      console.error('[ERROR] Unable to send socket request:', error);
    });

    socketReceiver.client.on('error', (error) => {
      console.error('[ERROR] Socket Mode client error:', error);
    });

    // Handle connection close and attempt reconnection
    socketReceiver.client.on('close', (code, reason) => {
      console.warn(`[WARN] Socket Mode connection closed (code: ${code}, reason: ${reason})`);
      // Don't exit immediately, let the retry logic handle reconnection
    });

    // Handle WebSocket errors that might cause the state machine error
    socketReceiver.client.on('error', (error) => {
      console.error('[ERROR] WebSocket error:', error);
      // Log additional context for debugging
      if (error.message && error.message.includes('server explicit disconnect')) {
        console.error('[ERROR] Server explicitly disconnected - this may be due to network issues or Slack service problems');
      }
    });

    // Store socket receiver for potential reconnection
    this.socketReceiver = socketReceiver;

    this.app = new App({
      token: process.env.SLACK_BOT_TOKEN,
      signingSecret: process.env.SLACK_SIGNING_SECRET,
      receiver: socketReceiver,
      logLevel: LogLevel.DEBUG, // Set to DEBUG for verbose logging
    });

    // Set up all event handlers
    this.setupEventHandlers();

    // Add a robust global error handler for all unhandled errors
    this.app.error(async (error) => {
      // Log the error with as much context as possible
      console.error('[GLOBAL ERROR] Unhandled error in Slack Bolt app:', error);
      // Attempt to notify the user if possible
      if (error && error.context && error.context.body && error.context.body.user_id && error.context.body.channel_id) {
        try {
          await this.app.client.chat.postEphemeral({
            channel: error.context.body.channel_id,
            user: error.context.body.user_id,
            text: ':x: Sorry, something went wrong with the bot. Please try again or contact support.'
          });
        } catch (notifyError) {
          console.error('[GLOBAL ERROR] Failed to notify user of error:', notifyError);
        }
      }
    });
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
    this.app.view('delete_backup_confirm', this.handleDeleteBackupConfirm.bind(this));
    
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
    try {
      await ack();
      const channel = body.channel_id;
      const text = (command.text || '').trim();
      const [subcommand, ...args] = text.split(' ');
      console.log('[LOG] Slash command received:', { text, subcommand, args, channel, user: body.user_id });
      try {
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
          case 'restore-backup':
            await this.handleRestoreBackupCommand(client, body, channel);
            break;
          case 'delete-backup':
            await this.handleDeleteBackupCommand(client, body, channel);
            break;
          case 'kill-kill-kill':
            await this.handleKillKillKillCommand(client, body, channel, args);
            break;
          default:
            if (text) {
              await this.openNewRotationModal(client, body.trigger_id, channel, text);
            } else {
              await this.openSelectModal(client, body.trigger_id, channel);
            }
        }
      } catch (error) {
        console.error('[ERROR] Slash command failed:', error);
        // Attempt to notify the user gracefully
        try {
          await client.chat.postEphemeral({
            channel,
            user: body.user_id,
            text: ':x: Sorry, something went wrong handling your command. Please try again or contact support.'
          });
        } catch (notifyError) {
          console.error('[ERROR] Failed to notify user of slash command error:', notifyError);
        }
      }
    } catch (error) {
      console.error('[ERROR] Slash command failed:', error);
      // Attempt to notify the user gracefully
      try {
        await client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: ':x: Sorry, something went wrong handling your command. Please try again or contact support.'
        });
      } catch (notifyError) {
        console.error('[ERROR] Failed to notify user of slash command error:', notifyError);
      }
    }
  }

  /**
   * Handles the reset command for a rotation.
   */
  async handleResetCommand(client, body, channel, args) {
    try {
      const rotationName = args.join(' ');
      if (!rotationName) {
        return client.chat.postEphemeral({
          channel, 
          user: body.user_id, 
          text: 'Please specify which rotation to reset. Usage: `/dill reset [rotation name]`'
        });
      }
      // Use normalized matching
      const allRotations = this.configStore.get(channel) || {};
      const matchKey = Object.keys(allRotations).find(
        k => normalizeRotationName(k) === normalizeRotationName(rotationName)
      );
      const cfg = matchKey ? this.configStore.getItem(channel, matchKey) : null;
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
      
      // Create backup after reset
      await this.createBackup();
      
      const newOrder = newSchedule[0].map((turn, i) => `${i+1}. <@${turn.user}>`).join('\n');
      return client.chat.postEphemeral({
        channel, 
        user: body.user_id, 
        text: `✅ The queue for *${rotationName}* has been reset and randomized.\n\nNew order:\n${newOrder}`
      });
    } catch (error) {
      console.error('[ERROR] handleResetCommand failed:', error);
      throw error;
    }
  }

  /**
   * Handles the help command.
   */
  async handleHelpCommand(client, body, channel) {
    try {
      const allRotations = this.configStore.get(channel);
      const rotationNames = Object.keys(allRotations || {});
      
      let helpText = '*Dill Bot Help*\n' +
        '• `/dill`: Opens the main interactive modal to view and manage all rotations.\n' +
        '• `/dill help`: Displays this help message. Nuh doi.\n' +
        '• `/dill pick [rotation-name]`: Manually triggers a pick from the specified rotation.\n' +
        '• `/dill reset [rotation-name]`: Instantly resets and randomizes the order of a rotation\'s queue.\n' +
        '• `/dill me`: Shows your next scheduled pick in rotations you belong to.\n' +
        '• `/dill status`: Shows bot status and statistics.\n' +
        '• `/dill restore-backup`: Restores all Dill data from the most recent backup in the configured Slack backup channel (if enabled).\n' +
        '• `/dill delete-backup`: Deletes all Dill backup messages from the configured Slack backup channel (if enabled). Use with caution.\n' +
        '• `/dill kill-kill-kill`: *Danger zone!* Wipes all Dill data and backups, resetting the bot to a clean slate.';
        
      
      if (rotationNames.length > 0) {
        helpText += '\n\n*Available rotations in this channel:*\n' + 
          rotationNames.map(name => `• \`${name}\``).join('\n');
      }
      
      return client.chat.postEphemeral({
        channel,
        user: body.user_id,
        text: helpText
      });
    } catch (error) {
      console.error('[ERROR] handleHelpCommand failed:', error);
      throw error;
    }
  }

  /**
   * Handles the status command.
   */
  async handleStatusCommand(client, body, channel) {
    try {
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
    } catch (error) {
      console.error('[ERROR] handleStatusCommand failed:', error);
      throw error;
    }
  }

  /**
   * Handles the pick command.
   */
  async handlePickCommand(client, body, channel, args) {
    try {
      const rotationName = args.join(' ');
      if (!rotationName) {
        return client.chat.postEphemeral({
          channel, 
          user: body.user_id, 
          text: 'Please specify which rotation to pick from. Usage: `/dill pick [rotation name]`'
        });
      }
      // Use normalized matching
      const allRotations = this.configStore.get(channel) || {};
      const matchKey = Object.keys(allRotations).find(
        k => normalizeRotationName(k) === normalizeRotationName(rotationName)
      );
      const cfg = matchKey ? this.configStore.getItem(channel, matchKey) : null;
      if (cfg) {
        // Check if a pick was already accepted for this rotation today
        const today = new Date();
        const todayISO = today.toISOString().split('T')[0];
        const events = this.analyticsService.analyticsStore.getItem('events', todayISO) || [];
        let acceptedToday = false;
        
        // Find if a pick for today was accepted for this rotation
        for (const e of events) {
          if (e.type === 'pick_accepted' && e.data.channelId === channel && normalizeRotationName(e.data.name) === normalizeRotationName(rotationName)) {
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
        // FIX: Pass matchKey (the config key) to startPick, not the user input
        const result = await this.startPick(channel, matchKey, today);
        return result;
      } else {
        // Debug log for failed match
        const attempted = normalizeRotationName(rotationName);
        const available = Object.keys(allRotations).map(k => `${k} => ${normalizeRotationName(k)}`).join(', ');
        console.warn(`[WARN] Could not find rotation. Attempted: '${attempted}'. Available: ${available}`);
        return client.chat.postEphemeral({
          channel, 
          user: body.user_id, 
          text: `Could not find a rotation named *${rotationName}*.`
        });
      }
    } catch (error) {
      console.error('[ERROR] handlePickCommand failed:', error);
      throw error;
    }
  }

  /**
   * Handles the me command to show user's upcoming picks.
   */
  async handleMeCommand(client, body, channel) {
    const userId = body.user_id;
    console.log('[LOG] Entered handleMeCommand', { userId, channel });
    console.log('[LOG] About to fetch allRotations');
    let allRotations;
    try {
      allRotations = this.configStore.get(channel);
      console.log('[LOG] allRotations:', allRotations);
    } catch (err) {
      console.error('[ERROR] Exception when fetching allRotations:', err);
      throw err;
    }
    try {
      let userScheduleText = [];
      const MAX_LOOKAHEAD = 30;
      for (const name of Object.keys(allRotations)) {
        try {
          const cfg = allRotations[name];
          console.log('[LOG] Checking rotation:', { name, cfg });
          if (cfg.members?.includes(userId)) {
            console.log('[LOG] User is a member of rotation:', name);
            const schedule = this.getRotationSchedule(channel, name, cfg.members);
            const nextPickDate = getUserNextPickDate(schedule, cfg, userId, MAX_LOOKAHEAD);
            if (nextPickDate) {
              const nextDateStr = formatDate(nextPickDate);
              console.log('[LOG] nextPickDate:', nextDateStr, 'for user:', userId);
              userScheduleText.push(`• *${name}*: Your next turn is on *${nextDateStr}*`);
            } else {
              userScheduleText.push(`• *${name}*: You are not scheduled in the next ${MAX_LOOKAHEAD} picks.`);
              console.warn(`[WARN] User ${userId} not found in next ${MAX_LOOKAHEAD} picks for rotation ${name}`);
            }
          }
        } catch (err) {
          console.error('[ERROR] Exception in rotation loop for', name, err);
          throw err;
        }
      }
      const responseText = userScheduleText.length > 0
        ? `Here are your upcoming rotation duties in this channel:\n${userScheduleText.join('\n')}`
        : "You are not currently a member of any active rotations in this channel.";
      console.log('[LOG] About to send postEphemeral in handleMeCommand', { userId, channel, responseText });
      await client.chat.postEphemeral({ channel, user: userId, text: responseText });
      console.log('[LOG] postEphemeral sent successfully in handleMeCommand', { userId, channel });
      console.log('[LOG] handleMeCommand completed without error', { userId, channel });
    } catch (error) {
      console.error(`[ERROR] handleMeCommand failed for user ${userId} in channel ${channel}:`, error);
      try {
        await client.chat.postEphemeral({
          channel,
          user: userId,
          text: ':x: Sorry, something went wrong while fetching your rotation schedule. Please check your rotation configuration or contact support.'
        });
      } catch (notifyError) {
        console.error('[ERROR] Failed to notify user of handleMeCommand error:', notifyError);
      }
    }
  }

  /**
   * Handles the restore-backup command.
   */
  async handleRestoreBackupCommand(client, body, channel) {
    try {
      if (!this.persistentStorageService) {
        await client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: ':warning: Persistent storage is not enabled or not initialized. Cannot restore from backup.'
        });
        return;
      }
      await client.chat.postEphemeral({
        channel,
        user: body.user_id,
        text: ':hourglass: Attempting to restore from the latest Slack backup...'
      });
      try {
        const backup = await this.persistentStorageService.loadFromSlack();
        if (backup) {
          const restored = this.persistentStorageService.restoreFromDump(backup);
          if (restored) {
            await client.chat.postEphemeral({
              channel,
              user: body.user_id,
              text: ':white_check_mark: Successfully restored from the latest Slack backup!'
            });
            // Optionally, re-schedule all jobs after restore
            this.scheduleAll();
            return;
          }
        }
        await client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: ':warning: No valid backup found or failed to restore from Slack.'
        });
      } catch (error) {
        await client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: `:x: Error restoring from backup: ${error.message}`
        });
      }
    } catch (error) {
      console.error('[ERROR] handleRestoreBackupCommand failed:', error);
      throw error;
    }
  }

  /**
   * Handles the delete-backup command (shows confirmation modal).
   */
  async handleDeleteBackupCommand(client, body, channel) {
    try {
      if (!this.persistentStorageService) {
        await client.chat.postEphemeral({
          channel,
          user: body.user_id,
          text: ':warning: Persistent storage is not enabled or not initialized. Cannot delete backups.'
        });
        return;
      }
      await client.views.open({
        trigger_id: body.trigger_id,
        view: {
          type: 'modal',
          callback_id: 'delete_backup_confirm',
          private_metadata: JSON.stringify({ channel, user: body.user_id }),
          title: { type: 'plain_text', text: 'Delete All Backups?' },
          submit: { type: 'plain_text', text: 'Delete All' },
          close: { type: 'plain_text', text: 'Cancel' },
          blocks: [
            {
              type: 'section',
              text: { type: 'mrkdwn', text: ':warning: *Are you sure you want to delete ALL Dill backups from the backup channel?*\n\nThis action cannot be undone.' }
            }
          ]
        }
      });
    } catch (error) {
      console.error('[ERROR] handleDeleteBackupCommand failed:', error);
      throw error;
    }
  }

  /**
   * Handles the confirmation modal for deleting all backups.
   */
  async handleDeleteBackupConfirm({ ack, body, view, client }) {
    try {
      await ack();
      let meta;
      try {
        meta = JSON.parse(view.private_metadata);
      } catch {
        meta = {};
      }
      const channel = meta.channel;
      const user = meta.user;
      if (!this.persistentStorageService) {
        await client.chat.postEphemeral({
          channel,
          user,
          text: ':warning: Persistent storage is not enabled or not initialized. Cannot delete backups.'
        });
        return;
      }
      // Notify user that deletion is starting
      await client.chat.postEphemeral({
        channel,
        user,
        text: ':hourglass: Deleting all Dill backups from the backup channel...'
      });
      try {
        // Fetch all messages from the backup channel
        const storageChannelId = this.persistentStorageService.storageChannelId;
        let hasMore = true;
        let cursor = undefined;
        let deletedCount = 0;
        while (hasMore) {
          const result = await this.app.client.conversations.history({
            channel: storageChannelId,
            limit: 200,
            cursor
          });
          for (const msg of result.messages) {
            // Only delete messages posted by Dill and containing backup markers
            if (msg.bot_id && msg.text && msg.text.includes('Dill Bot Database Backup')) {
              try {
                await this.app.client.chat.delete({ channel: storageChannelId, ts: msg.ts });
                deletedCount++;
              } catch (err) {
                // Ignore errors for already deleted messages
              }
            }
          }
          hasMore = result.has_more;
          cursor = result.response_metadata?.next_cursor;
        }
        await client.chat.postEphemeral({
          channel,
          user,
          text: `:white_check_mark: Deleted ${deletedCount} Dill backup messages from the backup channel.`
        });
      } catch (error) {
        await client.chat.postEphemeral({
          channel,
          user,
          text: `:x: Error deleting backups: ${error.message}`
        });
      }
    } catch (error) {
      console.error('[ERROR] handleDeleteBackupConfirm failed:', error);
      throw error;
    }
  }

  /**
   * Handles the kill-kill-kill command to erase all data and backups.
   */
  async handleKillKillKillCommand(client, body, channel, args) {
    try {
      const userId = body.user_id;
      // Require explicit confirmation
      if (args[0] !== 'confirm') {
        return client.chat.postEphemeral({
          channel,
          user: userId,
          text: ':warning: *DANGER ZONE!* This will erase ALL Dill data and backups.\nTo confirm, type: `/dill kill-kill-kill confirm`'
        });
      }
      const fs = require('fs');
      const files = ['configs.json', 'rotations.json', 'activestate.json', 'analytics.json'];
      let errors = [];
      // Overwrite all persistent files with empty JSON objects
      for (const file of files) {
        try {
          fs.writeFileSync(file, '{}');
        } catch (e) {
          errors.push(`Failed to clear ${file}: ${e.message}`);
        }
      }
      // Clear in-memory stores
      this.configStore.data = {};
      this.queueStore.data = {};
      this.stateStore.data = {};
      if (this.analyticsService && this.analyticsService.analyticsStore) {
        this.analyticsService.analyticsStore.data = {};
      }
      // Delete all Slack backups if persistent storage is enabled
      if (this.persistentStorageService && this.persistentStorageService.deleteAllBackups) {
        try {
          await this.persistentStorageService.deleteAllBackups();
        } catch (e) {
          errors.push(`Failed to delete Slack backups: ${e.message}`);
        }
      }
      if (errors.length === 0) {
        await client.chat.postEphemeral({
          channel,
          user: userId,
          text: ':white_check_mark: All Dill data and backups have been erased. The bot is now reset to a clean slate.'
        });
      } else {
        await client.chat.postEphemeral({
          channel,
          user: userId,
          text: ':warning: Some errors occurred during reset:\n' + errors.join('\n')
        });
      }
    } catch (error) {
      console.error('[ERROR] handleKillKillKillCommand failed:', error);
      throw error;
    }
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
            // --- BEGIN ROBUST, STABLE OVERVIEW LOGIC ---
            const { DateTime } = require('luxon');
            const { getNextOccurrences, formatDateTz, getIsoDateTz } = require('./utils/dateHelpers');

            // Use rotation timezone for all date logic
            const nowTz = DateTime.now().setZone(cfg.tz);
            const todayStr = formatDateTz(nowTz, cfg.tz);
            const todayISO = getIsoDateTz(nowTz, cfg.tz);
            const analytics = this.analyticsService;
            const events = analytics.analyticsStore.getItem('events', todayISO) || [];
            let acceptedTodayUser = null;
            let acceptedToday = false;
            for (const e of events) {
              if (e.type === 'pick_accepted' && e.data.channelId === channel && e.data.name === name) {
                acceptedTodayUser = e.data.user;
                acceptedToday = true;
                break;
              }
            }

            // Determine anchor date for next picks
            let anchorDate = nowTz;
            if (cfg.days?.includes(nowTz.toFormat('ccc').toLowerCase().slice(0,3))) {
              if (acceptedToday) {
                // If today's pick is accepted, anchor from next valid pick day
                anchorDate = nowTz.plus({ days: 1 });
                while (!cfg.days.includes(anchorDate.toFormat('ccc').toLowerCase().slice(0,3))) {
                  anchorDate = anchorDate.plus({ days: 1 });
                }
              } // else, today is a pick day and not accepted: anchor from today
            } else {
              // Today is not a pick day: anchor from next valid pick day
              anchorDate = nowTz.plus({ days: 1 });
              while (!cfg.days.includes(anchorDate.toFormat('ccc').toLowerCase().slice(0,3))) {
                anchorDate = anchorDate.plus({ days: 1 });
              }
            }

            // Generate enough pick dates for the current queue
            const members = cfg.members || [];
            const schedule = this.getRotationSchedule(channel, name, members);
            const currentCycle = schedule[0] || [];
            const nextCycle = schedule[1] || [];
            let displayCount;
            if (cfg.show_full_cycle) {
              displayCount = currentCycle.length + nextCycle.length;
            } else {
              displayCount = currentCycle.length;
            }
            const occurrences = getNextOccurrences(cfg, displayCount, anchorDate.toJSDate());

            // Debug logging for rotation config and queue state
            console.log(`[DEBUG] Overview for rotation '${name}':`);
            console.log(`[DEBUG]   cfg:`, JSON.stringify(cfg));
            console.log(`[DEBUG]   members:`, JSON.stringify(members));
            console.log(`[DEBUG]   currentCycle:`, JSON.stringify(currentCycle));
            console.log(`[DEBUG]   currentCycle.length:`, currentCycle.length);
            console.log(`[DEBUG]   occurrences:`, JSON.stringify(occurrences));
            console.log(`[DEBUG]   occurrences.length:`, occurrences.length);

            // Build display rows: assign each member their date
            let displayRows = [];
            if (currentCycle.length === 0 && nextCycle.length === 0) {
              displayRows.push({ empty: true });
            } else {
              // Current cycle
              for (let i = 0; i < currentCycle.length && i < occurrences.length; i++) {
                displayRows.push({
                  date: occurrences[i],
                  user: currentCycle[i].user,
                  status: 'future',
                  isDeferred: currentCycle[i].isDeferred || false,
                  skipIndex: i,
                  cycle: 'current'
                });
              }
              // Divider between cycles if showing full cycle and nextCycle exists
              if (cfg.show_full_cycle && nextCycle.length > 0) {
                displayRows.push({ divider: true });
                // Next cycle
                for (let j = 0; j < nextCycle.length && (currentCycle.length + j) < occurrences.length; j++) {
                  displayRows.push({
                    date: occurrences[currentCycle.length + j],
                    user: nextCycle[j].user,
                    status: 'future',
                    isDeferred: nextCycle[j].isDeferred || false,
                    skipIndex: currentCycle.length + j,
                    cycle: 'next'
                  });
                }
              }
            }
            console.log(`[DEBUG] displayRows.length for rotation '${name}':`, displayRows.length);
            console.log(`[DEBUG] displayRows contents for rotation '${name}':`, JSON.stringify(displayRows));
            // 4. Render displayRows
            for (let i = 0; i < displayRows.length; i++) {
              const row = displayRows[i];
              console.log(`[DEBUG] Rendering displayRow for rotation '${name}':`, JSON.stringify(row));
              if (row.divider) {
                blocks.push({ type: 'divider' });
                continue;
              }
              if (row.empty) {
                console.log(`[DEBUG] Rendering placeholder for rotation '${name}'.`);
                blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_No scheduled picks at the moment._' } });
                continue;
              }
              const formattedDate = formatDateTz(row.date, cfg.tz);
              let userText = `<@${row.user}>`;
              if (row.isDeferred) userText += ' _(deferred)_';
              let statusText = '';
              let accessory = null;
              if (row.status === 'accepted') {
                statusText = '   :white_check_mark:';
              } else if (row.status === 'pending') {
                statusText = '   _Pending_';
                accessory = {
                  type: 'button',
                  text: { type: 'plain_text', text: 'Skip', emoji: true },
                  action_id: 'future_skip',
                  value: JSON.stringify({ channel, name, user: row.user, index: row.skipIndex })
                };
              } else if (row.status === 'future') {
                accessory = {
                  type: 'button',
                  text: { type: 'plain_text', text: 'Skip', emoji: true },
                  action_id: 'future_skip',
                  value: JSON.stringify({ channel, name, user: row.user, index: row.skipIndex })
                };
              }
              blocks.push({
                type: 'section',
                text: { type: 'mrkdwn', text: `• ${formattedDate}: ${userText}${statusText}` },
                ...(accessory ? { accessory } : {})
              });
            }
            console.log(`[DEBUG] Final blocks for rotation '${name}':`, JSON.stringify(blocks, null, 2));
            // --- END ROBUST, STABLE OVERVIEW LOGIC ---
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

  /**
   * Handles rotation form submission (create/edit).
   */
  async handleRotationFormSubmission({ ack, body, view, client }) {
    try {
      await ack();
      
      const channel = body.channel_id;
      const name = view.state.values.dill_new_rotation_name.dill_new_rotation_name_input.value;
      const preName = view.state.values.dill_new_rotation_name.dill_new_rotation_name_input.value;
      const days = view.state.values.dill_new_rotation_days.dill_new_rotation_days_input.selected_option.value;
      const time = view.state.values.dill_new_rotation_time.dill_new_rotation_time_input.value;
      const tz = view.state.values.dill_new_rotation_tz.dill_new_rotation_tz_input.selected_option.value;
      const members = view.state.values.dill_new_rotation_members.dill_new_rotation_members_input.selected_users;
      const showFullCycle = view.state.values.dill_new_rotation_show_full_cycle.dill_new_rotation_show_full_cycle_input.value;
      const timeout = view.state.values.dill_new_rotation_timeout.dill_new_rotation_timeout_input.value;

      if (!name) {
        await client.views.update({
          view_id: body.view.id,
          hash: body.view.hash,
          view: {
            type: 'modal',
            callback_id: 'dill_new',
            title: { type: 'plain_text', text: 'New Rotation' },
            close: { type: 'plain_text', text: 'Close' },
            blocks: [
              {
                type: 'section',
                text: { type: 'mrkdwn', text: 'Please enter a name for the rotation.' },
                accessory: {
                  type: 'button',
                  text: { type: 'plain_text', text: 'Edit Rotation', emoji: true },
                  action_id: 'edit_rotation',
                  value: name // Pass the current name back to the modal
                }
              }
            ]
          }
        });
        return;
      }

      const cfg = this.configStore.getItem(channel, preName);
      if (cfg) {
        // Editing existing rotation
        cfg.name = name;
        cfg.days = days.split(',');
        cfg.time = time;
        cfg.tz = tz;
        cfg.members = members;
        cfg.show_full_cycle = showFullCycle === 'true';
        cfg.timeout = parseInt(timeout);
        this.configStore.setItem(channel, name, cfg);
        this.configStore.save();
        await this.openSelectModal(client, body.trigger_id, channel);
      } else {
        // Creating new rotation
        const newRotation = {
          name: name,
          days: days.split(','),
          time: time,
          tz: tz,
          members: members,
          show_full_cycle: showFullCycle === 'true',
          timeout: parseInt(timeout)
        };
        this.configStore.setItem(channel, name, newRotation);
        this.configStore.save();
        await this.openSelectModal(client, body.trigger_id, channel);
      }

      // After successful save, create backup
      await this.createBackup();
    } catch (error) {
      console.error('[ERROR] handleRotationFormSubmission failed:', error);
      throw error;
    }
  }

  /**
   * Handles rotation deletion.
   */
  async handleDeleteRotation(channel, name) {
    const cfg = this.configStore.getItem(channel, name);
    if (!cfg) {
      return;
    }

    // Confirm deletion
    await this.app.client.chat.postEphemeral({
      channel: channel,
      user: body.user_id,
      text: `Are you sure you want to delete *${name}*? This action cannot be undone. Type \`/dill confirm delete ${name}\` to proceed.`,
      thread_ts: body.ts
    });

    // Handle confirmation
    this.app.action('confirm_delete', async ({ ack, body, client }) => {
      await ack();
      await this.app.client.chat.postEphemeral({
        channel: channel,
        user: body.user_id,
        text: `Deleting *${name}*...`,
        thread_ts: body.ts
      });
      this.cleanupRotationData(channel, name);
      await this.createBackup();
      await this.openSelectModal(client, body.trigger_id, channel);
    });

    this.app.action('cancel_delete', async ({ ack, body, client }) => {
      await ack();
      await this.app.client.chat.postEphemeral({
        channel: channel,
        user: body.user_id,
        text: `Deletion cancelled for *${name}*.`,
        thread_ts: body.ts
      });
    });
  }

  /**
   * Starts a pick for a rotation.
   */
  async startPick(channel, name, pickDateOverride = null) {
    const cfg = this.configStore.getItem(channel, name);
    if (!cfg) {
      console.error(`[ERROR] startPick called with undefined config for channel=${channel}, name=${name}`);
      return;
    }
    const { getIsoDateTz, formatDateTz } = require('./utils/dateHelpers');
    const { DateTime } = require('luxon');
    // Use rotation timezone for analytics event lookup
    const nowTz = DateTime.now().setZone(cfg.tz);
    const todayISO = getIsoDateTz(nowTz, cfg.tz);
    const events = this.analyticsService.analyticsStore.getItem('events', todayISO) || [];
    let acceptedToday = false;
    for (const e of events) {
      if (e.type === 'pick_accepted' && e.data.channelId === channel && normalizeRotationName(e.data.name) === normalizeRotationName(name)) {
        acceptedToday = true;
        break;
      }
    }
    if (acceptedToday) {
      console.log(`[INFO] Skipping pick for ${name} in ${channel} - pick already accepted today`);
      return;
    }
    const { getNextUser, peekNextUser } = require('./utils/rotationHelpers');
    // Always use the current time in rotation tz for pickDate
    const pickDate = DateTime.now().setZone(cfg.tz).toJSDate();
    // Use peekNextUser so the user is not removed from the cycle until accepted/skipped
    const turn = peekNextUser(this.queueStore, channel, name, cfg);
    if (!turn) return; // No users in the rotation.
    const { buildPickBlocks } = require('./utils/slackHelpers');
    // Remove 'expired' argument from buildPickBlocks
    const blocks = buildPickBlocks(name, turn.user, cfg.tz, pickDate);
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

    // After successful pick creation, create backup
    await this.createBackup();
  }

  /**
   * Handles pick timeout.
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
      // Use rotation timezone for display
      const { DateTime } = require('luxon');
      const { buildPickBlocks } = require('./utils/slackHelpers');
      const pickDate = DateTime.now().setZone(cfg.tz).toJSDate();
      const now = DateTime.now().setZone(cfg.tz);
      const pickDateTz = DateTime.fromJSDate(pickDate).setZone(cfg.tz);
      const expired = pickDateTz < now;
      const blocks = buildPickBlocks(pick.name, nextTurn.user, cfg.tz, pickDate, expired);
      await slackApiCall(this.app.client.chat.update, {
        channel: channelId,
        ts: messageTs,
        text: `A new rotation pick for ${pick.name}`,
        blocks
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

    // After successful timeout handling, create backup
    await this.createBackup();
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
                   normalizeRotationName(event.data.name) === normalizeRotationName(name));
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
              normalizeRotationName(event.data.name) === normalizeRotationName(oldName)) {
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
   * Initializes the persistent storage service after Slack client is ready.
   */
  async initializePersistentStorage() {
    try {
      // Get the storage channel ID from environment or use a default
      const storageChannelId = process.env.DILL_STORAGE_CHANNEL_ID;
      
      if (!storageChannelId) {
        console.warn('[WARN] DILL_STORAGE_CHANNEL_ID not set, persistent storage disabled');
        return;
      }

      // Create the persistent storage service
      this.persistentStorageService = new PersistentStorageService(
        this.app.client,
        storageChannelId,
        {
          configStore: this.configStore,
          queueStore: this.queueStore,
          stateStore: this.stateStore,
          analyticsService: this.analyticsService
        },
        config
      );

      // Initialize and load any existing backup
      const backupLoaded = await this.persistentStorageService.initialize();
      
      if (backupLoaded) {
        console.log('[INFO] Database restored from Slack backup');
      } else {
        console.log('[INFO] Starting with fresh database, will create initial backup');
        // Create initial backup
        await this.persistentStorageService.createBackup();
      }

    } catch (error) {
      console.error('[ERROR] Failed to initialize persistent storage:', error);
    }
  }

  /**
   * Creates a backup of the current database state.
   * This should be called after any important data changes.
   */
  async createBackup() {
    if (this.persistentStorageService) {
      try {
        await this.persistentStorageService.createBackup();
      } catch (error) {
        console.error('[ERROR] Failed to create backup:', error);
      }
    }
  }

  /**
   * Starts the bot and all background services.
   */
  async start() {
    try {
      console.log('[INFO] Starting Dill Bot...');
      
      // Start the Slack app
      await this.app.start();
      console.log('[INFO] Slack app started successfully');
      
      // Initialize persistent storage after Slack client is ready
      await this.initializePersistentStorage();
      
      // Schedule all rotations
      this.scheduleAll();
      console.log('[INFO] All rotations scheduled');
      
      // Start HTTP server for health checks
      this.startHttpServer();
      
      // Set up graceful shutdown
      this.setupGracefulShutdown();
      
      console.log('[INFO] Dill Bot is ready! 🥒');
      
    } catch (error) {
      console.error('[ERROR] Failed to start Dill Bot:', error);
      throw error;
    }
  }

  /**
   * Starts the Slack app with retry logic for connection issues.
   */
  async startWithRetry(maxRetries = 5, retryDelay = 5000) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`[INFO] Starting Slack app (attempt ${attempt}/${maxRetries})...`);
        await this.app.start();
        console.log('[INFO] Slack app started successfully');
        return;
      } catch (error) {
        console.error(`[ERROR] Failed to start Slack app (attempt ${attempt}/${maxRetries}):`, error.message);
        
        if (attempt === maxRetries) {
          throw new Error(`Failed to start Slack app after ${maxRetries} attempts: ${error.message}`);
        }
        
        console.log(`[INFO] Retrying in ${retryDelay / 1000} seconds...`);
        await new Promise(resolve => setTimeout(resolve, retryDelay));
        
        // Increase delay for next attempt (exponential backoff)
        retryDelay = Math.min(retryDelay * 1.5, 30000);
      }
    }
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
        const connectionStatus = this.getConnectionStatus();
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: connectionStatus.connected ? 'healthy' : 'degraded',
          service: 'dill-bot',
          timestamp: new Date().toISOString(),
          uptime: process.uptime(),
          memory: `${memoryUsage}MB`,
          activeJobs: activeJobs,
          connection: connectionStatus,
          message: connectionStatus.connected ? 'Dill Bot is running and healthy!' : 'Dill Bot is running but connection is down'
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
      try {
        this.timeoutService.stopTimeoutReaper();
        console.log('✅ Timeout reaper stopped');
        this.schedulerService.stopAllJobs();
        console.log('✅ Scheduler jobs stopped');
        // Close HTTP server if it exists
        if (this.httpServer) {
          console.log('ℹ️ Closing HTTP server...');
          await new Promise((resolve) => {
            this.httpServer.close(() => {
              console.log('🌐 HTTP server closed');
              resolve();
            });
          });
        }
        console.log('ℹ️ Stopping app...');
        if (this.app && this.app.stop) {
          await this.app.stop();
          console.log('✅ App stopped');
        } else {
          console.log('⚠️ No app.stop() method found');
        }
      } catch (err) {
        console.error('❌ Error during shutdown:', err);
      } finally {
        console.log('🚪 Exiting process');
        process.exit(0);
      }
    };

    // Force exit if shutdown takes too long (10 seconds)
    let shutdownInitiated = false;
    const shutdownWithTimeout = (signal) => {
      if (shutdownInitiated) return;
      shutdownInitiated = true;
      // Set a 10s timeout to force exit
      setTimeout(() => {
        console.error('⏰ Shutdown taking too long, forcing exit');
        process.exit(1);
      }, 10000);
      shutdown(signal);
    };

    process.on('SIGINT', () => shutdownWithTimeout('SIGINT'));
    process.on('SIGTERM', () => shutdownWithTimeout('SIGTERM'));

    // Add global error handlers to prevent crashes
    process.on('uncaughtException', (error) => {
      console.error('[FATAL] Uncaught Exception:', error);
      console.error('[FATAL] Stack trace:', error.stack);
      
      // If it's a WebSocket state machine error, log it but don't crash
      if (error.message && error.message.includes('Unhandled event')) {
        console.error('[FATAL] WebSocket state machine error detected - attempting graceful recovery');
        // Don't exit immediately, let the app try to recover
        return;
      }
      
      // For other uncaught exceptions, exit after a delay
      setTimeout(() => {
        console.error('[FATAL] Exiting due to uncaught exception');
        process.exit(1);
      }, 5000);
    });

    process.on('unhandledRejection', (reason, promise) => {
      console.error('[FATAL] Unhandled Rejection at:', promise, 'reason:', reason);
      // Exit after a delay, similar to uncaughtException
      setTimeout(() => {
        console.error('[FATAL] Exiting due to unhandled promise rejection');
        process.exit(1);
      }, 5000);
    });
  }

  /**
   * Checks if the Slack connection is healthy.
   */
  isConnectionHealthy() {
    if (!this.socketReceiver || !this.socketReceiver.client) {
      return false;
    }
    
    // Check if the WebSocket is connected
    return this.socketReceiver.client.connected;
  }

  /**
   * Gets connection status information.
   */
  getConnectionStatus() {
    if (!this.socketReceiver || !this.socketReceiver.client) {
      return { connected: false, status: 'No socket receiver' };
    }
    
    return {
      connected: this.socketReceiver.client.connected,
      status: this.socketReceiver.client.connected ? 'Connected' : 'Disconnected',
      url: this.socketReceiver.client.url || 'Unknown'
    };
  }

  /**
   * Checks connection health and logs any issues.
   */
  checkConnectionHealth() {
    const status = this.getConnectionStatus();
    
    if (!status.connected) {
      console.warn(`[WARN] Slack connection is down: ${status.status}`);
      
      // Log additional details if available
      if (this.socketReceiver && this.socketReceiver.client) {
        const client = this.socketReceiver.client;
        console.warn(`[WARN] Connection details:`, {
          url: client.url,
          readyState: client.readyState,
          connected: client.connected
        });
      }
    } else {
      // Log successful health check occasionally (every 10th check = every 50 minutes)
      if (Math.random() < 0.1) {
        console.log('[INFO] Slack connection health check: OK');
      }
    }
  }
}

// Helper to normalize rotation names for comparison (case-insensitive, emoji-insensitive)
function normalizeRotationName(name) {
  // Remove all emoji (unicode emoji regex), trim, and lowercase
  // Emoji regex from: https://stackoverflow.com/a/41164587/508355
  return (name || '')
    .replace(/[\p{Emoji_Presentation}\p{Emoji}\u200d]+/gu, '')
    .toLowerCase()
    .trim();
}

module.exports = DillBot; 