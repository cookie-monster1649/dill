// ── Pick Lifecycle ────────────────────────────────────────────────────────────
//
// Manages the automated pick flow: posting a pick message to Slack, scheduling
// all rotations on startup, and running the per-rotation daily reset.
//
// These are intentionally separated from app.js because they represent a
// distinct domain concern (the rotation engine) rather than framework wiring.

const { DateTime } = require('luxon');
const { slackApiCall } = require('../utils/slackHelpers');
const { buildPickBlocks } = require('../utils/slackHelpers');
const { getIsoDateTz } = require('../utils/dateHelpers');
const { peekNextUser, handleUserSkip, resetDailySkips } = require('../utils/rotationHelpers');
const { normalizeRotationName } = require('../utils/rotationHelpers');
const { getUnavailableReason } = require('./availabilityHelpers');
const { hasSpeakingOrder } = require('../utils/speakingOrderHelpers');
const { recordSpeakingOrderPick, postSpeakingOrder } = require('./speakingOrderLifecycle');
const { weekInterval, legacyAnchorWeek } = require('../utils/pickSchedule');
const { refileMisdatedAccepts } = require('../utils/acceptRepair');
const { recordPickPosted, sendPickReminder } = require('./pickReminder');

// ── Pick Dispatch ─────────────────────────────────────────────────────────────

/**
 * Posts a pick message for the given rotation. Uses peekNextUser (non-
 * destructive) so the queue isn't advanced until the user accepts or skips.
 *
 * Guards against duplicate picks on the same day by checking today's analytics
 * events before posting.
 *
 * @param {object} bot      - The DillBot instance
 * @param {string} channel  - Slack channel ID
 * @param {string} name     - Rotation name (must match the config store key)
 * @param {Date}   [pickDateOverride] - Unused; kept for call-site compatibility
 */
async function startPick(bot, channel, name) {
  const cfg = bot.configStore.getItem(channel, name);
  if (!cfg) {
    console.error(`[ERROR] startPick called with no config – channel=${channel}, name=${name}`);
    return;
  }

  // ── Duplicate-pick guard ──
  // Check today's events (in the rotation's own timezone) before posting.
  // Without this guard, a skip followed by scheduleAll would re-fire the pick.
  const todayISO = getIsoDateTz(new Date(), cfg.tz);
  const todaysEvents = bot.analyticsService.analyticsStore.getItem('events', todayISO) || [];
  const alreadyAccepted = todaysEvents.some(
    e => e.type === 'pick_accepted'
      && e.data.channelId === channel
      && normalizeRotationName(e.data.name) === normalizeRotationName(name)
  );
  if (alreadyAccepted) {
    console.log(`[INFO] Skipping pick for '${name}' in ${channel} – already accepted today`);
    return;
  }

  // ── Availability-aware auto-skip ──────────────────────────────────────────
  // If the next user is unavailable today (leave, non-working day or opted
  // out of this rotation, in the rotation's timezone), skip them
  // automatically and move to the next member. Guard against an infinite loop
  // by capping attempts at the number of rotation members.
  // The moment, not just the date, so people in other timezones are checked
  // against their own calendar day
  const pickMoment  = DateTime.now().setZone(cfg.tz);
  const pickDateIso = pickMoment.toISODate();
  const maxAutoSkips = (cfg.members || []).length;
  let autoSkipCount = 0;

  let turn = peekNextUser(bot.queueStore, channel, name, cfg);
  while (turn && autoSkipCount < maxAutoSkips) {
    const reason = getUnavailableReason(bot, channel, turn.user, pickMoment, cfg);
    if (!reason) break;
    console.log(`[INFO] Auto-skipping <@${turn.user}> for '${name}' – ${reason} ${pickDateIso}`);
    handleUserSkip(bot.queueStore, channel, name, turn.user, cfg);
    turn = peekNextUser(bot.queueStore, channel, name, cfg);
    autoSkipCount++;
  }

  if (!turn) {
    // No one is available – post a notice rather than picking nobody silently
    console.warn(`[WARN] No members available for '${name}' in ${channel} on ${pickDateIso}`);
    try {
      await slackApiCall(bot.app.client.chat.postMessage, {
        channel,
        text: `:palm_tree: *${name}*: No one’s available today – no pick this round.`,
      });
    } catch (error) {
      console.error(`[ERROR] Failed to post no-one-available notice for '${name}':`, error);
    }
    return;
  }

  // ── Post the pick message ──
  const pickDate = DateTime.now().setZone(cfg.tz).toJSDate();
  const blocks = buildPickBlocks(name, turn.user, cfg.tz, pickDate, cfg.pickNotes);

  // Join the channel first; this fails silently for DMs (expected)
  try {
    await bot.app.client.conversations.join({ channel });
  } catch (e) {
    console.warn(`[WARN] Could not join channel ${channel}: ${e.data?.error || e.message}`);
  }

  try {
    const posted = await slackApiCall(bot.app.client.chat.postMessage, {
      channel,
      text: `A new rotation pick for ${name}`,
      blocks,
    });
    // Lets the optional not-accepted reminder find this message later
    if (posted?.ts) recordPickPosted(bot, channel, name, posted.ts, pickDateIso);
    // Starts the cycle so the speaking order posts on the following list day
    if (hasSpeakingOrder(cfg)) recordSpeakingOrderPick(bot, channel, name, pickDateIso);
  } catch (error) {
    console.error(`[ERROR] Failed to post pick message for '${name}' in ${channel}:`, error);
  }

  await bot.createBackup();
}

// ── Scheduler Initialisation ──────────────────────────────────────────────────

/**
 * Stops all existing cron jobs then re-creates one per rotation from the
 * current configStore. Called on startup and after any config change.
 *
 * @param {object} bot - The DillBot instance
 */
function scheduleAll(bot) {
  console.log('[INFO] Initialising rotation schedules...');
  bot.schedulerService.stopAllJobs();

  migrateMissingAnchors(bot);
  repairMisdatedAccepts(bot);

  const allChannels = bot.configStore.data || {};
  for (const channel of Object.keys(allChannels)) {
    const channelRotations = allChannels[channel] || {};
    for (const name of Object.keys(channelRotations)) {
      const cfg = bot.configStore.getItem(channel, name);
      if (cfg?.days) {
        bot.schedulerService.scheduleJob(
          channel,
          name,
          cfg,
          (ch, n) => startPick(bot, ch, n),
          (ch, n, config) => performRotationDailyReset(bot, ch, n, config),
          (ch, n) => postSpeakingOrder(bot, ch, n),
          (ch, n) => sendPickReminder(bot, ch, n)
        );
      }
    }
  }

  console.log(`[INFO] Schedule initialisation complete – ${bot.schedulerService.getActiveJobCount()} jobs active`);
}

// ── Anchor Migration ──────────────────────────────────────────────────────────

/**
 * Gives every non-weekly rotation an anchorWeek. Rotations saved before
 * anchors existed get one derived from the old startDate rule, so their next
 * pick stays on the same date after upgrading.
 *
 * @param {object} bot - The DillBot instance
 */
function migrateMissingAnchors(bot) {
  let changed = false;
  const allChannels = bot.configStore.data || {};

  for (const channel of Object.keys(allChannels)) {
    for (const name of Object.keys(allChannels[channel] || {})) {
      const cfg = bot.configStore.getItem(channel, name);
      if (!cfg?.days || weekInterval(cfg) === 1 || cfg.anchorWeek) continue;

      const anchorWeek = legacyAnchorWeek(cfg);
      bot.configStore.setItem(channel, name, { ...cfg, anchorWeek });
      console.log(`[INFO] Anchored '${name}' in ${channel} to week of ${anchorWeek}`);
      changed = true;
    }
  }

  if (changed) {
    bot.configStore.save();
    bot.createBackup();
  }
}

// ── Accept Date Repair ────────────────────────────────────────────────────────

/**
 * Re-files acceptances that were stored under the click date instead of the
 * pick's date (see utils/acceptRepair), so the duplicate-pick guard stops
 * blocking real picks. Also corrects the accepted person's lastAcceptedDate
 * if it still holds the wrong date. A no-op once the data is clean.
 *
 * @param {object} bot - The DillBot instance
 */
function repairMisdatedAccepts(bot) {
  const store = bot.analyticsService.analyticsStore;
  const tzFor = (channel, name) => bot.configStore.getItem(channel, name)?.tz;
  const { events, moved } = refileMisdatedAccepts(store.get('events'), tzFor);
  if (moved.length === 0) return;

  store.data.events = events;
  store.save();

  // ── Queue dates ──
  for (const { channelId, name, user, from, to } of moved) {
    const schedule = bot.queueStore.getItem(channelId, name);
    const entry = Array.isArray(schedule) ? schedule.find(t => t.user === user) : null;
    if (entry?.lastAcceptedDate === from) entry.lastAcceptedDate = to;
    console.log(`[INFO] Re-filed '${name}' acceptance by ${user} from ${from} to ${to}`);
  }
  bot.queueStore.save();
  bot.createBackup();
}

// ── Daily Reset ───────────────────────────────────────────────────────────────

/**
 * Clears all skip flags and re-sorts the queue by lastAcceptedDate for a
 * single rotation. Called by the per-rotation 00:01 cron job.
 *
 * @param {object} bot    - The DillBot instance
 * @param {string} channel
 * @param {string} name
 * @param {object} config - The rotation config (used by resetDailySkips)
 */
async function performRotationDailyReset(bot, channel, name, config) {
  console.log(`[INFO] Daily reset for '${name}' in ${channel} (tz: ${config.tz})`);
  try {
    resetDailySkips(bot.queueStore, channel, name, config);
    console.log(`[INFO] Daily reset complete for '${name}'`);
  } catch (error) {
    console.error(`[ERROR] Daily reset failed for '${name}' in ${channel}:`, error);
  }
}

module.exports = { startPick, scheduleAll, performRotationDailyReset };
