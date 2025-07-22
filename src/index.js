/**
 * Main entry point for Dill Bot.
 * 
 * This file initializes and starts the Dill Bot application.
 * It's designed to be simple and easy to understand.
 */

const DillBot = require('./app');

/**
 * Main function to start the bot.
 */
async function main() {
  try {
    // Create and start the bot
    const bot = new DillBot();
    await bot.start();
  } catch (error) {
    console.error('[ERROR] Failed to start Dill Bot:', error);
    process.exit(1);
  }
}

// Start the application
main(); console.log("[DEBUG] DillBot is running and logging to console");
