#!/usr/bin/env node

/**
 * Test script to verify Dill Bot connection handling
 */

require('dotenv').config();

const DillBot = require('./src/app');

async function testConnection() {
  console.log('🧪 Testing Dill Bot connection...');
  
  try {
    const bot = new DillBot();
    
    // Test connection status before starting
    console.log('📊 Initial connection status:', bot.getConnectionStatus());
    
    // Start the bot
    console.log('🚀 Starting bot...');
    await bot.start();
    
    // Wait a moment for connection to establish
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    // Check connection status after starting
    console.log('📊 Connection status after start:', bot.getConnectionStatus());
    
    // Test health check
    console.log('🔍 Testing health check...');
    bot.checkConnectionHealth();
    
    console.log('✅ Connection test completed successfully!');
    
    // Keep the bot running for a bit to test stability
    console.log('⏳ Keeping bot running for 30 seconds to test stability...');
    await new Promise(resolve => setTimeout(resolve, 30000));
    
    console.log('🏁 Test completed. Shutting down...');
    process.exit(0);
    
  } catch (error) {
    console.error('❌ Connection test failed:', error);
    process.exit(1);
  }
}

// Handle test interruption
process.on('SIGINT', () => {
  console.log('\n🛑 Test interrupted by user');
  process.exit(0);
});

// Run the test
testConnection(); 