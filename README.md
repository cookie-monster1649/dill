🥒 Dill Bot
===============
Pickle is dead. Turnip was on the horizon. But Dill is here, fresh, aromatic and entirely separate from the veggies. No dev knowledge and entirely bug ridden (probably) this vibe coding experiment is an attempt to fill the void Pickle left in our world. 

Dill Bot is a Slack application designed to manage rotations, and other scheduled team tasks with ease. It provides a simple, interactive interface within Slack to create, manage, and automate user queues per channel.

Please excuse the AI's sense of note taking. It doesn't fully understand what it means to be human, nor how not to take "write comments that can be understood by a junior engineer" (ie, me) too literally.  

## Features

### Definitions

-    Rotation: The highest level structure responsible for organizing tasks and automating member allocation. It has a unique name and contains configurations like schedule frequency, days, time, timezone, and member list.

-   Member: A user added to a rotation, eligible to be randomly selected for tasks. Members can be managed, added, or removed from the rotation.

-   Cycle: A randomized list within a rotation containing all its members. Each cycle has a finite, random order of members. Only the current, next, and after cycles (3 total) are calculated and stored for practical purposes but this limit is kept flexible for potential feature expansion.

-   Pick: When a rotation's schedule triggers, a pick is made – a specific member is selected for a particular day. The pick's cycle and any deferral status (edge case) are associated with it.

-   Queue: A sequential list of picks generated from the cycles of a rotation, providing an easy way to track upcoming picks. The queue stores information about each pick's cycle and any deferral status.



```
Rotation
│
├─ Schedule (frequency, days, trigger time, timezone)
│
├─ Members (list of users)
│  ├─ Cycle 1 (random order)
│  └─ Cycle 2 (random order)
│    ...
│
└─ Queue (sequential list of picks from cycles)
   ├─ Pick 1 (member, cycle, deferral status)
   ├─ Pick 2 (member, cycle, deferral status)
   └─...
```

### Core Functionality

-   Create, Edit, and Delete Rotations: Easily manage multiple, independent rotations within any Slack channel for managing on-call rotations, dividing project tasks, organizing meeting facilitators or more.
    
-   Round Robin Strategy: All rotations automatically follow a simple round-robin (first-in, first-out) queue.

-   Flexible operation: When the rotation picks a member triggered based on the schedule, a post is created which informs the rotation name, the date of the rotation, the member picked, and options to Accept, or Skip are present on the post. 
    
-   Automatic Queue Reset for cycles: Each rotation is populated from the member list. When a cycle is formed (each cycle containing all members from the list) the member list is randomized into a queue. Each time a new cycle is required, this queue is created and stored so that it can be persistently retrieves. 

-   Persistent Storage: Your rotation configurations and user queues are saved locally in `configs.json` and `rotations.json`, so they persist even if the bot restarts.

-   Graceful handling of changes: As teams should be flexible, this system can gracefully manage when users are added or removed from the member list, even mid-cycle. This also applies to changes to the trigger date/time and more. 


### Slash Commands

The bot is controlled through a primary slash command, `/dill`, with several sub-commands:

-   `/dill`: Opens the main interactive modal to view and manage all rotations in the current channel.
    
-   `/dill pick [rotation-name]`: Manually triggers a pick from the specified rotation.
    
-   `/dill reset [rotation-name]`: Instantly resets and randomizes the order of a rotation's queue including all calculated cycles.

-   `/dill me`: Presents a private message to the user triggering the command returning rotations they're a member in and the date of the next pick for their user. 
    
-   `/dill help`: Displays a private brief, ephemeral help message.

-   `/dill restore-backup`: Restores all Dill data from the most recent backup in the configured Slack backup channel. Only available if persistent storage is enabled. Notifies the user of success or failure.

-   `/dill delete-backup`: Deletes all Dill backup messages from the configured Slack backup channel. Shows a confirmation modal before deleting. Only available if persistent storage is enabled. Use with caution—this action cannot be undone.

-   `/dill kill-kill-kill`: *Danger zone!* Instantly wipes all Dill data and backups, resetting the bot to a clean slate. This command:
    - Overwrites all persistent data files (`configs.json`, `rotations.json`, `activestate.json`, `analytics.json`) with `{}` (empty JSON object), but does not delete them.
    - Clears all in-memory state.
    - Deletes all Dill backup messages from the configured Slack backup channel (if enabled).
    - Requires confirmation: run `/dill kill-kill-kill confirm` to proceed.
    - The bot remains fully operational and ready for new data after this reset.

**Manual Reset:**
If you ever need to manually reset Dill, simply overwrite the following files with `{}`:
  - `configs.json`
  - `rotations.json`
  - `activestate.json`
  - `analytics.json`
This will clear all data and allow the system to start fresh.

### Interactive UI & Workflow

-   Central Management Modal: The `/dill` command opens a user-friendly modal that lists all existing rotations and shows a preview of the next 5 upcoming picks for each (by default), and when relevant separated by a subtle line between cycles. Optionally you can set per rotation to show all picks for the full current cycle and next cycle.
    
-   Live UI Updates: When you save changes to a rotation, the main list automatically refreshes to show the latest state. This also applies when a user is skipped from within the Central Management Modal. 
    
-   In-Place Message Updates: To reduce channel noise, the bot's messages update in-place. A prompt to a user transforms into a confirmation message upon acceptance, creating a single, clean record of the hand-off.
    
-   Silent Operations: When a user skips, the bot silently moves to the next person in the queue without posting extra messages to the channel, keeping channels tidy. When a skip occurs, a record of skips for a given day's pick will be logged within the thread of the post.

-   Slack first: This app is designed to be a Slack first bot and takes advantage of Slack software to build the most intuitive and easy to use bot possible. 

-   Easy navigation: Buttons are clear and distinct from one another in purpose. For instance, a Save button will only exist if there's something to save, otherwise all modals will have a 'Close' button. 



### Scheduling & Automation

-   Advanced Scheduling Frequency: Configure rotations to run on a `Weekly`, `Fortnightly` (every 2 weeks), or `Monthly` (every 4 weeks) basis.

-   Equal allocation: In order to maintain equality across the picks, each cycle contains each member once (with the exception of an edge case if they're the last user in a given cycle). If a user skips, they still have their turn within the cycle, but are pushed to the back of that cycle's queue. 
    
-   Flexible Day & Time Selection: Set schedules to run on specific days of the week at a specific time (30 minute intervals).
    
-   Global Timezones: Set the schedule for any timezone using a simple UTC offset dropdown (from `UTC-12:00` to `UTC+14:00`).
    
-   Optional Timeouts: You can set an optional timeout (in minutes). If a user doesn't respond in time, they are automatically skipped. If left blank, the bot will wait indefinitely.
    
 

-   Central Skip function: For scheduling ahead of time, the 'Skip' function can be manually triggered for any pick within any cycle from within the Central Management Modal, putting them to the back of that cycle's queue.

-   Edge case management: When a pick is skipped but is also at the end of a given cycle's queue, then the member's pick for that cycle is added to the next cycle with the tag "deferred". This is the only exception for the "one pick per member per cycle" rule, where a cycle may contain the member's standard pick, but also the deferred pick from the previous cycle. 
    

## Setup and Installation

Follow these steps to get the dill Bot running in your Slack workspace.

#### 1\. Prerequisites

-   [Node.js](https://nodejs.org/) (v20.14.0 or higher)
    
-   A Slack App with Socket Mode enabled and the required permissions/scopes.
    
-   A way of hosting on the 24/7 provider of your choosing.

#### 2\. Clone the Repository

Bash

```
git clone <your-repository-url>
cd <project-directory>
```

#### 3\. Install Dependencies

Bash

```
npm install
```

#### 4\. Configure Environment Variables

Create a file named `.env` in the root of your project directory. This file will store the necessary tokens for your Slack app.
```
# xoxb-… bot token
SLACK_BOT_TOKEN=

# xapp-… app-level token (for Socket Mode)
SLACK_APP_TOKEN=

# your Signing Secret from Slack App settings
SLACK_SIGNING_SECRET=
```

#### 5\. Run the Bot

Start the application with the following command:

Bash

```
npm start
```

If successful, you will see the message "⚡️ Dill Bot is running!" in your console. You can now invite the bot to a channel in Slack and start using the `/dill` command.

#### 6\. Add the Bot
Private channels: 
- Invite the bot to a channel (`/invite @dillbot`) so you can start using the `/dill` command.

Public channels: 
- Simply run the `/dill` command to get started.

## Persistent Storage with Slack Channel

This bot uses a Slack channel for persistent backups. Only one backup message is kept in the channel at any time.

- **Set up a private channel in your workspace for backups.**
- **Get the Channel ID** (starts with 'C').
- **Set the environment variable `DILL_STORAGE_CHANNEL_ID` to your channel ID.**
- **Grant your bot the `chat:write`, `chat:delete`, and `channels:history` permissions** in your Slack app configuration.
- Each backup will update or replace the previous backup message, so the channel is never cluttered.

**Note:** The channel will only ever contain the most recent backup message.

## Timezone Handling

**Important:** Timezone must always be used when calculating rotations, including all date math, day-of-week checks, and pick scheduling. All rotation logic and helpers should use the rotation's configured timezone for robust and correct scheduling.

## 🏗️ Code Architecture

This bot has been refactored into a modular architecture for better maintainability and readability. For detailed information about the code structure and how to work with it, see [README_MODULAR.md](README_MODULAR.md).

### Quick Overview
- **Entry Point**: `src/index.js` - Simple startup file
- **Main App**: `src/app.js` - Application orchestrator
- **Services**: `src/services/` - Business logic (analytics, scheduling, timeouts)
- **Utils**: `src/utils/` - Helper functions (dates, rotations, Slack API)
- **Stores**: `src/stores/` - Data persistence layer
- **Handlers**: `src/handlers/` - Slack interaction responses

This modular structure makes the code much more approachable for junior engineers while maintaining all original functionality. 

## 🔧 Troubleshooting

### Connection Issues

If you encounter WebSocket connection errors like `Unhandled event 'server explicit disconnect' in state 'connecting'`, the bot now includes improved error handling and automatic retry logic.

**Common causes:**
- Network connectivity issues
- Slack service temporary outages
- Firewall or proxy blocking WebSocket connections
- Invalid or expired Slack tokens

**Solutions:**
1. **Check your environment variables** - Ensure `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, and `SLACK_SIGNING_SECRET` are correctly set
2. **Verify Slack app configuration** - Make sure Socket Mode is enabled in your Slack app settings
3. **Check network connectivity** - Ensure your server can reach Slack's WebSocket endpoints
4. **Monitor logs** - The bot now includes detailed connection logging and health checks

**Testing connection:**
```bash
# Run the connection test script
node test-connection.js
```

**Health check endpoint:**
```bash
# Check bot health (if running on port 3000)
curl http://localhost:3000/health
```

### Bot Not Responding

If the bot stops responding to commands:

1. **Check the logs** for any error messages
2. **Verify the bot is still running** - Look for the "⚡️ Dill Bot is running!" message
3. **Check connection status** - The health endpoint will show if the Slack connection is active
4. **Restart the bot** - The improved error handling should prevent crashes, but a restart may be needed for network issues

### Performance Issues

- **Memory usage** - The bot logs memory usage and will warn if it gets too high
- **Rate limiting** - Built-in rate limiting prevents API abuse
- **Analytics cleanup** - Old analytics data is automatically cleaned up daily 