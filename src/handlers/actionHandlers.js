/**
 * Action handlers for Slack interactions.
 * 
 * This module contains all the action handlers for Slack button clicks,
 * modal submissions, and other interactive elements.
 */

const { slackApiCall } = require('../utils/slackHelpers');
const { handleUserSkip, handleFutureSkip } = require('../utils/rotationHelpers');
const { formatDateTz } = require('../utils/dateHelpers');
const { DateTime } = require('luxon');
const { buildPickBlocks } = require('../utils/slackHelpers');


/**
 * Action handler class for managing all Slack action responses.
 */
class ActionHandlers {
  /**
   * Creates a new ActionHandlers instance.
   * 
   * @param {DillBot} bot - The main bot instance
   */
  constructor(bot) {
    this.bot = bot;
  }

  /**
   * Handles the 'Create New' button action.
   */
  async handleCreateNewAction({ ack, body, client }) {
    await ack();
    try {
      const channel = body.view.private_metadata;
      
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('TIMEOUT')), 1500);
      });
      
      const viewPromise = Promise.resolve(
        this.bot.buildNewRotationView(channel)
      );
      const view = await Promise.race([viewPromise, timeoutPromise]);
      
      await client.views.push({
        trigger_id: body.trigger_id,
        view
      });
    } catch (error) {
      if (error.message === 'TIMEOUT') {
        console.warn('[WARN] Building create view timed out.');
      } else if (error.code === 'slack_webapi_platform_error' && error.data?.error === 'expired_trigger_id') {
        console.warn('[WARN] Trigger ID expired while building create view.');
      } else {
        console.error('[ERROR] Failed to open create rotation view:', error);
        // Attempt to notify the user
        if (body.user && body.channel) {
          try {
            await client.chat.postEphemeral({
              channel: body.channel.id || body.channel,
              user: body.user.id || body.user,
              text: ':x: Sorry, something went wrong creating the rotation. Please try again.'
            });
          } catch (notifyError) {
            console.error('[ERROR] Failed to notify user of create error:', notifyError);
          }
        }
      }
    }
  }

  /**
   * Handles the 'Edit Rotation' button action.
   */
  async handleEditRotationAction({ ack, body, client }) {
    await ack();
    try {
      const channel = body.view.private_metadata;
      const rotationName = body.actions[0].value;
      
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('TIMEOUT')), 1500);
      });
      
      const viewPromise = Promise.resolve(
        this.bot.buildNewRotationView(channel, rotationName)
      );
      const view = await Promise.race([viewPromise, timeoutPromise]);
      
      await client.views.push({
        trigger_id: body.trigger_id,
        view
      });
    } catch (error) {
      if (error.message === 'TIMEOUT') {
        console.warn('[WARN] Building edit view timed out.');
      } else if (error.code === 'slack_webapi_platform_error' && error.data?.error === 'expired_trigger_id') {
        console.warn('[WARN] Trigger ID expired while building edit view.');
      } else {
        console.error('[ERROR] Failed to open edit rotation view:', error);
        // Attempt to notify the user
        if (body.user && body.channel) {
          try {
            await client.chat.postEphemeral({
              channel: body.channel.id || body.channel,
              user: body.user.id || body.user,
              text: ':x: Sorry, something went wrong editing the rotation. Please try again.'
            });
          } catch (notifyError) {
            console.error('[ERROR] Failed to notify user of edit error:', notifyError);
          }
        }
      }
    }
  }

  /**
   * Handles the 'Delete Rotation Start' button action.
   */
  async handleDeleteStartAction({ ack, body, client }) {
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
      } else {
        console.error('[ERROR] Failed to open delete confirmation view:', error);
        // Attempt to notify the user
        if (body.user && body.channel) {
          try {
            await client.chat.postEphemeral({
              channel: body.channel.id || body.channel,
              user: body.user.id || body.user,
              text: ':x: Sorry, something went wrong deleting the rotation. Please try again.'
            });
          } catch (notifyError) {
            console.error('[ERROR] Failed to notify user of delete error:', notifyError);
          }
        }
      }
    }
  }

  /**
   * Handles the 'Accept' button action.
   */
  async handleAcceptAction({ ack, body, client }) {
    await ack();

    const channelId = body.channel.id;
    const messageTs = body.message.ts;
    const responder = body.user.id;
    
    // Get pick state before tracking event
    const pickState = this.bot.timeoutService.getPickData(channelId, messageTs);
    if (!pickState) return;
    const { name, user } = pickState;
    // Get rotation config for timezone
    const cfg = this.bot.configStore.getItem(channelId, name) || {};
    const date = new Date();
    const dateISO = date.toISOString().split('T')[0];

    // Track acceptance event with more context
    this.bot.analyticsService.trackEvent('pick_accepted', {
      channelId,
      responder,
      messageTs,
      name, // rotation name
      user, // picked user
      date: dateISO, // ISO date for easier querying
      ...pickState // optionally include all pickState fields for debugging
    });
  
    // --- Remove picked user from current cycle (progress round robin) ---
    const schedule = this.bot.queueStore.getItem(channelId, name) || [];
    if (Array.isArray(schedule[0])) {
      // Remove the picked user from the current cycle
      schedule[0] = schedule[0].filter(turn => turn.user !== user);
      this.bot.queueStore.setItem(channelId, name, schedule);
      this.bot.queueStore.save();
    }

    // Use rotation timezone for display
    const dateString = formatDateTz(date, cfg.tz);
  
    // Clean up the state so the buttons can't be used again
    this.bot.timeoutService.removePickTimeout(channelId, messageTs);

    // --- Robust startFromDate handling: delete after first pick ---
    if (cfg.startFromDate) {
      const pickDateISO = date.toISOString().split('T')[0];
      const startFromISO = new Date(cfg.startFromDate).toISOString().split('T')[0];
      if (pickDateISO === startFromISO) {
        delete cfg.startFromDate;
        this.bot.configStore.setItem(channelId, name, cfg);
        this.bot.configStore.save();
      }
    }

    const newText = `*${name}*: <@${user}>\n*Date*: ${dateString}\n*Status*: Accepted ✅`;
    await client.chat.update({
      channel: channelId,
      ts: messageTs,
      text: `Rotation ${name} accepted.`,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: newText } }]
    });

    // Create backup after pick acceptance
    await this.bot.createBackup();
  }

  /**
   * Handles the 'Skip' button action by moving the skipped user
   * to the end of the current rotation cycle and picking the next user.
   */
  async handleSkipAction({ ack, body, client }) {
    await ack();

    const channelId = body.channel.id;
    const messageTs = body.message.ts;
    const responder = body.user.id;

    // Track skip event
    this.bot.analyticsService.trackEvent('pick_skipped', {
      channelId,
      responder,
      messageTs
    });

    // Retrieve the current pick state
    const pickState = this.bot.timeoutService.getPickData(channelId, messageTs);
    if (!pickState) return;  // nothing to do

    const { name, user: skippedUser } = pickState;
    const cfg = this.bot.configStore.getItem(channelId, name) || {};

    //
    // ─── ROTATION LOGIC ────────────────────────────────────────────────────────────
    //
    // Fetch the existing schedule from the queue store
    const schedule = this.bot.queueStore.getItem(channelId, name) || [];
    const currentCycle = Array.isArray(schedule[0]) ? schedule[0] : [];

    // Remove the skipped user from wherever they are in the cycle
    const newCycle = currentCycle.filter(turn => turn.user !== skippedUser);
    // Push them to the end of the current cycle
    newCycle.push({ user: skippedUser });

    // Rebuild the schedule with the updated current cycle
    const updatedSchedule = [ newCycle, ...schedule.slice(1) ];
    this.bot.queueStore.setItem(channelId, name, updatedSchedule);

    // The next user to pick is now the head of the updated cycle
    const nextUser = newCycle[0]?.user;
    //
    // ────────────────────────────────────────────────────────────────────────────────
    //

    // Post the skip reason in a thread
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: messageTs,
      text: `*${name}*: <@${responder}> skipped <@${skippedUser}>. Moving on to <@${nextUser}>.`
    });

    // Prepare the new pick UI
    const now = DateTime.now().setZone(cfg.tz);
    const pickDate = now.toJSDate();
    const expired = false; // just-skipped picks are never expired immediately
    const blocks = buildPickBlocks(name, nextUser, cfg.tz, pickDate, expired);

    // Update the original message to show the new pick
    await client.chat.update({
      channel: channelId,
      ts: messageTs,
      text: `Rotation pick for ${name}: <@${nextUser}>`,
      blocks
    });

    // Update the timeout service so this message now maps to the new user
    this.bot.timeoutService.setTimeoutForPick(
      channelId,
      messageTs,
      { name, user: nextUser },
      cfg.timeout
    );

    // Persist a backup of the updated queue state
    await this.bot.createBackup();
  }

  /**
   * Handles the 'Future Skip' button action.
   */
  async handleFutureSkipAction({ ack, body, client }) {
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
      const cfg = this.bot.configStore.getItem(channel, name) || {};
      
      // Handle the future skip
      handleFutureSkip(this.bot.queueStore, channel, name, index, cfg);
      
      // Try to update the modal view
      try {
        const timeoutPromise = new Promise((_, reject) => {
          setTimeout(() => reject(new Error('TIMEOUT')), 2000);
        });
        
        const blocksPromise = this.bot.buildRotationsViewBlocks(channel);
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
            if (updateError.code === 'slack_webapi_platform_error' && 
                updateError.data?.error === 'hash_conflict' && 
                retryCount < maxRetries) {
              retryCount++;
              console.warn(`[WARN] Hash conflict on attempt ${retryCount}, retrying...`);
              await new Promise(resolve => setTimeout(resolve, 200 * retryCount));
              if (updateError.data?.view?.hash) {
                body.view.hash = updateError.data.view.hash;
              }
            } else {
              throw updateError;
            }
          }
        }
      } catch (viewError) {
        if (viewError.message === 'TIMEOUT') {
          console.warn('[WARN] Building rotation blocks timed out during skip.');
        } else if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'not_found') {
          console.warn('[WARN] Could not update modal view - it may have been closed.');
        } else if (viewError.code === 'slack_webapi_platform_error' && viewError.data?.error === 'hash_conflict') {
          console.warn('[WARN] Hash conflict when updating modal view - view may have been modified by user.');
        } else {
          console.error('[ERROR] Failed to update modal view:', viewError);
        }
        // Attempt to notify the user
        if (body.user && body.channel) {
          try {
            await client.chat.postEphemeral({
              channel: body.channel.id || body.channel,
              user: body.user.id || body.user,
              text: ':x: Sorry, something went wrong skipping the rotation. Please try again.'
            });
          } catch (notifyError) {
            console.error('[ERROR] Failed to notify user of skip error:', notifyError);
          }
        }
      }
      // Create backup after all UI updates
      await this.bot.createBackup();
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
  }

  /**
   * Handles view submission for the main selection modal.
   */
  async handleViewSubmission({ ack }) {
    await ack();
  }

  /**
   * Handles rotation form submission (create/edit).
   */
  async handleRotationFormSubmission({ ack, body, view, client }) {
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

    // Validate rotation name
    const newName = v.name_block.name_input.value.trim();
    if (!newName) {
      return ack({
        response_action: 'errors',
        errors: { name_block: 'Rotation name cannot be empty.' }
      });
    }
    
    if (newName.length > 50) {
      return ack({
        response_action: 'errors',
        errors: { name_block: 'Rotation name must be 50 characters or less.' }
      });
    }
    // Allow all Unicode except control characters (no newlines, tabs, etc.)
    if (/[^\P{C}]/u.test(newName)) {
      return ack({
        response_action: 'errors',
        errors: { name_block: 'Rotation name cannot contain control characters (newlines, tabs, etc.).' }
      });
    }

    // Extract form values
    const newMembers = v.member_block.members_select.selected_users || [];
    const days = v.schedule_days.days_select.selected_options?.map(o => o.value) || [];
    const time = v.schedule_time.time_input.selected_time;
    const frequency = v.frequency_block.frequency_select.selected_option?.value || 'weekly';
    const tzValue = v.schedule_tz.tz_select.selected_option?.value || 'Etc/GMT+0';
    const timeoutValue = v.timeout_block.timeout_input.value;

    const oldCfg = this.bot.configStore.getItem(channel, editingName);
    const oldMembers = oldCfg?.members || [];
    // Extract Start From Date (optional)
    let startFromDate = v.start_from_date_block?.start_from_date_input?.selected_date;
    if (startFromDate) {
      // Convert YYYY-MM-DD to ISO string at midnight UTC
      startFromDate = new Date(startFromDate + 'T00:00:00.000Z').toISOString();
    } else if (oldCfg?.startFromDate) {
      startFromDate = oldCfg.startFromDate;
    } else {
      // Default to today
      startFromDate = new Date().toISOString();
    }
    
    let timeout = null;
    if (timeoutValue && !isNaN(parseInt(timeoutValue))) {
      const parsedTimeout = parseInt(timeoutValue);
      if (parsedTimeout >= this.bot.config.MIN_TIMEOUT_MINUTES && 
          parsedTimeout <= this.bot.config.MAX_TIMEOUT_MINUTES) {
        timeout = parsedTimeout;
      }
    }
    
    const displayOpts = v.display_options_block.display_options_select.selected_options.map(o => o.value);

    await ack();
    
    const newConfig = {
      days, 
      time, 
      members: newMembers,
      tz: tzValue, 
      timeout, 
      frequency,
      show_full_cycle: displayOpts.includes('show_full_cycle'),
      startFromDate,
      startDate: oldCfg?.startDate || new Date().toISOString()
    };

    this.bot.configStore.setItem(channel, newName, newConfig);
    
    if (editingName) {
      if (editingName !== newName) {
        // Rename the rotation data instead of deleting it
        this.bot.renameRotationData(channel, editingName, newName);
      }

      const membersAdded = newMembers.filter(m => !oldMembers.includes(m));
      const membersRemoved = oldMembers.filter(m => !newMembers.includes(m));
      
      if (membersRemoved.length > 0) {
        console.log(`[INFO] Removing ${membersRemoved.length} members from rotation "${newName}": ${membersRemoved.join(', ')}`);
      }
      
      let schedule = this.bot.getRotationSchedule(channel, newName, oldMembers);
      schedule = schedule.map(cycle => cycle.filter(turn => !membersRemoved.includes(turn.user)));

      if (membersAdded.length > 0) {
        const { generateShuffledCycle } = require('../utils/rotationHelpers');
        
        console.log(`[INFO] Adding ${membersAdded.length} new members to rotation "${newName}": ${membersAdded.join(', ')}`);
        // For each future cycle, append new members to the end. If the cycle doesn't exist, create it as a shuffled cycle of all current members.
        for (let i = 1; i <= 2; i++) {
          if (schedule.length > i) {
            // Append new members to the end of the cycle
            for (const user of membersAdded) {
              // Only add if not already present in the cycle
              if (!schedule[i].some(turn => turn.user === user)) {
                schedule[i].push({ user, isDeferred: false });
              }
            }
            console.log(`[INFO] Appended new members to cycle ${i}`);
          } else {
            // Create the cycle as a shuffled cycle of all current members
            schedule.push(generateShuffledCycle(newMembers));
            console.log(`[INFO] Created new cycle ${i} with all members`);
          }
        }
      }
      
      this.bot.queueStore.setItem(channel, newName, schedule);
    } else {
      const { generateShuffledCycle } = require('../utils/rotationHelpers');
      const schedule = [
        generateShuffledCycle(newMembers),
        generateShuffledCycle(newMembers),
        generateShuffledCycle(newMembers)
      ];
      this.bot.queueStore.setItem(channel, newName, schedule);
    }

    this.bot.configStore.save();
    this.bot.queueStore.save();
    
    // Create backup after data changes
    await this.bot.createBackup();
    
    this.bot.scheduleAll();

    // Update the modal view
    const newBlocks = await this.bot.buildRotationsViewBlocks(channel);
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
  }

  /**
   * Handles delete confirmation submission.
   */
  async handleDeleteConfirmation({ ack, view, client, body }) {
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

    await ack();

    // Clean up all rotation-related data
    this.bot.cleanupRotationData(channel, name);

    // Create backup after deletion
    await this.bot.createBackup();

    // Update the original overview modal
    try {
      const newBlocks = await this.bot.buildRotationsViewBlocks(channel);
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
        console.error("[ERROR] Couldn't update view:", viewError.data?.error || viewError.message);
      }
    }
  }
}

module.exports = ActionHandlers; 