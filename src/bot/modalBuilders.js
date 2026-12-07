// ── Modal Builders ────────────────────────────────────────────────────────────
//
// Builds and opens the Slack modals that make up Dill's UI. Separated from
// app.js because modal-construction logic is verbose and has its own reason
// to change (UI tweaks) that's distinct from routing or lifecycle concerns.

const { buildNewRotationView } = require("../utils/slackHelpers");
const {
  compareByLastAccepted,
  getRotationSchedule,
  estimateNextPickDates,
} = require("../utils/rotationHelpers");
const { getUnavailableReason, REASON_LABELS } = require("./availabilityHelpers");
const { nextPickTime } = require("../utils/pickSchedule");
const { DateTime } = require("luxon");
const { buildTabRow } = require("./surveyModalBuilders");

// ── Main Overview Modal ───────────────────────────────────────────────────────

/**
 * Opens the main "Dill Rotations" overview modal for a channel.
 * Uses a 2-second timeout guard because Slack expires trigger IDs quickly;
 * if block construction takes too long we'd get an opaque API error.
 *
 * @param {object} bot
 * @param {object} client    - Slack WebClient
 * @param {string} triggerId
 * @param {string} channel
 */
async function openSelectModal(bot, client, triggerId, channel) {
  try {
    const blocks = await Promise.race([
      buildRotationsViewBlocks(bot, channel),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("TIMEOUT")), 2000),
      ),
    ]);

    await client.views.open({
      trigger_id: triggerId,
      view: {
        type: "modal",
        callback_id: "dill_select",
        private_metadata: channel,
        title: { type: "plain_text", text: "Dill Rotations" },
        close: { type: "plain_text", text: "Close" },
        blocks,
      },
    });
  } catch (error) {
    if (error.message === "TIMEOUT") {
      console.warn("[WARN] Building rotation blocks timed out.");
    } else if (error.data?.error === "expired_trigger_id") {
      console.warn("[WARN] Trigger ID expired while opening overview modal.");
    } else {
      throw error;
    }
  }
}

/**
 * Opens the create/edit rotation form modal, pre-populated for edits.
 *
 * @param {object} bot
 * @param {object} client
 * @param {string} triggerId
 * @param {string} channel
 * @param {string} [preName=''] - Existing rotation name when editing
 */
async function openNewRotationModal(
  bot,
  client,
  triggerId,
  channel,
  preName = "",
) {
  const existingConfig = preName
    ? bot.configStore.getItem(channel, preName)
    : null;
  const view = buildNewRotationView(
    channel,
    preName,
    existingConfig,
    bot.timezoneOptions,
  );
  await client.views.open({ trigger_id: triggerId, view });
}

/**
 * Builds the rotation form view object (without opening it).
 * Called by ActionHandlers when pushing the form onto an existing modal stack.
 *
 * @param {object} bot
 * @param {string} channel
 * @param {string} [preName='']
 * @returns {object} Slack view payload
 */
function buildNewRotationViewForBot(bot, channel, preName = "", overrides = null) {
  const storedConfig = preName
    ? bot.configStore.getItem(channel, preName)
    : null;
  // Overrides let the modal re-render with unsaved changes (e.g. type switch)
  const existingConfig = overrides
    ? { ...(storedConfig || {}), ...overrides }
    : storedConfig;
  const schedule =
    preName && existingConfig
      ? getRotationSchedule(
          bot.queueStore,
          channel,
          preName,
          existingConfig.members || [],
        )
      : null;
  return buildNewRotationView(
    channel,
    preName,
    existingConfig,
    bot.timezoneOptions,
    schedule,
  );
}

// ── Next Pick Line ────────────────────────────────────────────────────────────

/**
 * One-line summary of when the rotation next picks, so non-weekly rotations
 * aren't a guessing game.
 *
 * Example text: "Next pick date is *Tue 3 November* at 10:00 (fortnightly)"
 *
 * @param {object} cfg - Rotation config
 * @returns {object} Slack context block
 */
function buildNextPickBlock(cfg) {
  const next = nextPickTime(cfg);
  const text = next
    ? `Next pick date is *${next.toFormat("ccc d LLLL")}* at ${next.toFormat("HH:mm")} (${cfg.frequency || "weekly"})`
    : "_No upcoming pick scheduled – check the days and time in settings._";

  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

// ── Rotation Overview Blocks ──────────────────────────────────────────────────

/**
 * Builds the full block array for the overview modal, iterating over all
 * rotations in the channel and rendering each member's queue position and
 * last-accepted date.
 *
 * Example shape of one rotation's queue (schedule):
 *   [
 *     { user: 'U123', isSkipped: false, lastAcceptedDate: '2024-11-01' },
 *     { user: 'U456', isSkipped: true,  lastAcceptedDate: null },
 *   ]
 *
 * @param {object} bot
 * @param {string} channel
 * @returns {Promise<object[]>} Slack blocks array
 */
async function buildRotationsViewBlocks(bot, channel) {
  const channelConfig = bot.configStore.get(channel);
  const rotationNames = Object.keys(channelConfig);
  const blocks = [];

  // ── Tab navigation ────────────────────────────────────────────────────────
  // Slack has no native tabs; see buildTabRow in surveyModalBuilders.js.
  blocks.push(buildTabRow(channel, "rotations"));
  blocks.push({ type: "divider" });

  const validRotations = rotationNames.filter((r) => {
    const cfg = channelConfig[r];
    return typeof cfg === "object" && cfg !== null && Array.isArray(cfg.days);
  });

  if (validRotations.length > 0) {
    blocks.push({
      type: "header",
      text: { type: "plain_text", text: "Existing rotations" },
    });
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "_Queue order may change with skips and daily resets._",
        },
      ],
    });

    for (const name of validRotations) {
      const cfg = channelConfig[name];
      const members = cfg.members || [];

      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: `*${name}*` },
        accessory: {
          type: "button",
          text: { type: "plain_text", text: ":gear:", emoji: true },
          action_id: "edit_rotation",
          value: name,
        },
      });

      blocks.push(buildNextPickBlock(cfg));

      if (members.length > 0) {
        try {
          blocks.push(...buildQueueBlocks(bot, channel, name, cfg, members));
        } catch (error) {
          console.error(`[ERROR] Loading queue for "${name}":`, error);
          blocks.push({
            type: "section",
            text: { type: "mrkdwn", text: "_Could not load queue._" },
          });
        }
      } else {
        blocks.push({
          type: "section",
          text: { type: "mrkdwn", text: "_This rotation has no members._" },
        });
      }

      blocks.push({ type: "divider" });
    }
  } else {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "Welcome to Dill Rotations! 🥒\n\nThis bot helps you manage on-call shifts and other scheduled hand-offs. There are no rotations set up in this channel yet.",
      },
    });
  }

  blocks.push({ type: "divider" });
  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: "*Create a new rotation*" },
    accessory: {
      type: "button",
      text: { type: "plain_text", text: "New Rotation" },
      action_id: "create_new",
      style: "primary",
    },
  });

  return blocks;
}

/**
 * Returns the full Slack view payload for the Rotations overview modal.
 * Used by the open_rotations_tab action to switch back from the Leave view
 * via views.update without reopening a new modal.
 *
 * @param {object} bot
 * @param {string} channel
 * @returns {Promise<object>} Slack view payload
 */
async function buildRotationsView(bot, channel) {
  const blocks = await buildRotationsViewBlocks(bot, channel);
  return {
    type: "modal",
    callback_id: "dill_select",
    private_metadata: channel,
    title: { type: "plain_text", text: "Dill Rotations" },
    close: { type: "plain_text", text: "Close" },
    blocks,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Builds the member-list blocks for one rotation in the overview modal.
 * Sorts the queue by lastAcceptedDate (oldest first) before rendering.
 *
 * Each row shows the user mention, skip status, and last-accepted date:
 *   • @Alice • Last accepted: 2024-11-01
 *   • @Bob _(skipped)_ • Never accepted
 *
 * @param {object} bot
 * @param {string} channel
 * @param {string} name
 * @param {object} cfg
 * @param {string[]} members
 * @returns {object[]} Slack blocks
 */
function buildQueueBlocks(bot, channel, name, cfg, members) {
  let schedule = getRotationSchedule(bot.queueStore, channel, name, members);

  // Sort by lastAcceptedDate so the display matches the actual pick order.
  // Null (never accepted) always sorts first.
  schedule = [...schedule].sort(compareByLastAccepted);

  if (schedule.length === 0) {
    return [
      {
        type: "section",
        text: { type: "mrkdwn", text: "_No members in queue._" },
      },
    ];
  }

  // Estimate next pick dates for up to 12 members.
  // Must run before the display re-sort so it uses the real queue order.
  const nextPickDates = estimateNextPickDates(
    schedule,
    cfg,
    bot,
    channel,
    12,
  );

  // Fallback moment for labelling people with no estimate (see below).
  // null when nothing is scheduled.
  const nextPick = nextPickTime(cfg);

  // Re-sort for display only — does not affect the stored queue.
  // Primary: next up date ascending (soonest first; members with an estimate rank above those without).
  // Secondary: lastAcceptedDate oldest-first for members with no estimate (same as queue order).
  // JS sort is stable so ties preserve the existing lastAcceptedDate order within each group.
  schedule.sort((a, b) => {
    const aDate = nextPickDates.get(a.user);
    const bDate = nextPickDates.get(b.user);
    if (aDate && bDate) return aDate.localeCompare(bDate);
    if (aDate) return -1;
    if (bDate) return 1;
    return compareByLastAccepted(a, b);
  });

  // Build field pairs: [position + memberText, nextUpText] per entry.
  // Each section block holds up to 5 pairs (Slack caps fields at 10 elements).
  // Example row: ['1. @Alice', 'Mon 19 May'] or ['4. @Dave _(not working)_', '—']
  const fieldPairs = schedule.map((entry, i) => {
    let userText = `${i + 1}. <@${entry.user}>`;

    // The label describes the same day as the "Next up" column, so the two
    // never contradict. The estimate already skips days someone is on leave,
    // not working or opted out, so anyone with a date is available on it and
    // gets no label. Only people with no estimate ('—') are labelled, judged
    // at the rotation's next pick – e.g. someone opted out of every pick day.
    const hasEstimate = nextPickDates.has(entry.user);
    const reason = !hasEstimate && nextPick
      ? getUnavailableReason(bot, channel, entry.user, nextPick, cfg)
      : null;
    if (reason) {
      userText += ` _(${REASON_LABELS[reason]})_`;
    } else if (entry.isSkipped) {
      userText += " _(skipped)_";
    }

    const estimatedDate = nextPickDates.get(entry.user);
    const nextUpText = estimatedDate
      ? DateTime.fromISO(estimatedDate).toFormat("ccc d LLLL")
      : "—";

    return [
      { type: "mrkdwn", text: userText },
      { type: "mrkdwn", text: nextUpText },
    ];
  });

  // Column header — rendered once before the chunked data rows
  const headerBlock = {
    type: "section",
    fields: [
      { type: "mrkdwn", text: "*Member*" },
      { type: "mrkdwn", text: "*Next up (estimated)*" },
    ],
  };

  // Chunk into groups of 5 pairs and emit one section block per chunk
  const CHUNK_SIZE = 5;
  const dataBlocks = [];
  for (let i = 0; i < fieldPairs.length; i += CHUNK_SIZE) {
    const chunk = fieldPairs.slice(i, i + CHUNK_SIZE);
    dataBlocks.push({
      type: "section",
      fields: chunk.flat(),
    });
  }

  return [headerBlock, ...dataBlocks];
}

module.exports = {
  openSelectModal,
  openNewRotationModal,
  buildNewRotationViewForBot,
  buildRotationsViewBlocks,
  buildRotationsView,
};
