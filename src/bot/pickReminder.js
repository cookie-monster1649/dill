// ── Pick Reminder ─────────────────────────────────────────────────────────────
//
// Sends the optional "you haven't accepted yet" nudge. startPick records each
// pick message's ts as a 'pick_posted' event; at reminder time we re-read that
// message from Slack, because it is the source of truth for whether the pick
// is still open and who it currently points at (Skip rewrites it in place).

const { slackApiCall, extractRotationInfo } = require('../utils/slackHelpers');
const { getIsoDateTz } = require('../utils/dateHelpers');
const { normalizeRotationName } = require('../utils/rotationHelpers');

// ── Recording ─────────────────────────────────────────────────────────────────

/**
 * Stores the pick message's ts under the pick date so the reminder can find it.
 * Stored event e.g. { type: 'pick_posted', data: { channelId: 'C1', name: 'Standup', messageTs: '1793646000.000100' } }
 */
function recordPickPosted(bot, channel, name, messageTs, dateISO) {
  bot.analyticsService.trackEvent('pick_posted', { channelId: channel, name, messageTs }, dateISO);
}

// Latest pick message posted today for this rotation, or null
function findTodaysPickTs(bot, channel, name, tz) {
  const todayISO = getIsoDateTz(new Date(), tz);
  const events = bot.analyticsService.analyticsStore.getItem('events', todayISO) || [];
  const posted = events.filter(e =>
    e.type === 'pick_posted'
      && e.data.channelId === channel
      && normalizeRotationName(e.data.name) === normalizeRotationName(name)
  );
  return posted.length ? posted[posted.length - 1].data.messageTs : null;
}

// ── Sending ───────────────────────────────────────────────────────────────────

/**
 * Posts a thread reminder if today's pick message still has Accept/Skip
 * buttons. Accepted or all-on-leave messages have no dill_confirm block, so
 * extractRotationInfo returns null and nothing is sent.
 */
async function sendPickReminder(bot, channel, name) {
  const cfg = bot.configStore.getItem(channel, name);
  if (!cfg?.reminderEnabled) return;

  const messageTs = findTodaysPickTs(bot, channel, name, cfg.tz);
  if (!messageTs) {
    console.log(`[INFO] No pick posted today for '${name}' in ${channel} – no reminder`);
    return;
  }

  try {
    const history = await slackApiCall(bot.app.client.conversations.history, {
      channel, latest: messageTs, inclusive: true, limit: 1,
    });
    const message = history.messages?.find(m => m.ts === messageTs);
    const info = message && extractRotationInfo(message.blocks || []);
    if (!info?.userId) {
      console.log(`[INFO] '${name}' pick already resolved – no reminder`);
      return;
    }

    await slackApiCall(bot.app.client.chat.postMessage, {
      channel,
      thread_ts: messageTs,
      text: `:alarm_clock: <@${info.userId}>, reminder – you're up for *${name}* and haven't accepted yet. Please Accept or Skip.`,
    });
    console.log(`[INFO] Sent pick reminder for '${name}' to ${info.userId}`);
  } catch (error) {
    console.error(`[ERROR] Failed to send pick reminder for '${name}' in ${channel}:`, error);
  }
}

module.exports = { recordPickPosted, sendPickReminder };
