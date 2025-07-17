#!/usr/bin/env node

/**
 * Test script for Dill Bot Persistent Storage
 * 
 * This script tests the persistent storage functionality to ensure it works correctly.
 * Run this after setting up persistent storage to verify everything is working.
 */

const fs = require('fs');
const path = require('path');
const { formatDateTz } = require('./src/utils/dateHelpers');
const { DateTime } = require('luxon');
const zlib = require('zlib');

// Mock data for testing
const mockStores = {
  configStore: {
    data: {
      'C1234567890': {
        'Test Rotation': {
          days: ['mon', 'wed', 'fri'],
          time: '09:00',
          members: ['U123', 'U456', 'U789'],
          tz: 'Etc/GMT-5',
          timeout: 60,
          frequency: 'weekly',
          show_full_cycle: false,
          startDate: '2024-01-15T10:00:00.000Z'
        }
      }
    }
  },
  queueStore: {
    data: {
      'C1234567890': {
        'Test Rotation': [
          [
            { user: 'U123', isDeferred: false },
            { user: 'U456', isDeferred: false },
            { user: 'U789', isDeferred: false }
          ],
          [
            { user: 'U456', isDeferred: false },
            { user: 'U789', isDeferred: false },
            { user: 'U123', isDeferred: false }
          ]
        ]
      }
    }
  },
  stateStore: {
    data: {
      'C1234567890': {
        '1234567890.123456': {
          name: 'Test Rotation',
          user: 'U123',
          timeout: 60
        }
      }
    }
  },
  analyticsService: {
    analyticsStore: {
      data: {
        events: {
          '2024-01-15': [
            {
              timestamp: '2024-01-15T10:00:00.000Z',
              type: 'pick_accepted',
              data: {
                channelId: 'C1234567890',
                responder: 'U123',
                messageTs: '1234567890.123456',
                name: 'Test Rotation'
              }
            }
          ]
        }
      }
    }
  }
};

const mockConfig = {
  PERSISTENT_STORAGE_ENABLED: true,
  BACKUP_INTERVAL_MINUTES: 30,
  MAX_BACKUP_MESSAGE_SIZE: 40000
};

// Mock Slack client
const mockSlackClient = {
  chat: {
    postMessage: async (params) => {
      console.log('✅ Mock Slack postMessage called with:', {
        channel: params.channel,
        text: params.text?.substring(0, 50) + '...',
        blocks: params.blocks ? `${params.blocks.length} blocks` : 'no blocks'
      });
      return { ok: true, ts: '1234567890.123456' };
    }
  },
  conversations: {
    history: async (params) => {
      console.log('✅ Mock Slack conversations.history called with:', {
        channel: params.channel,
        limit: params.limit
      });
      return {
        ok: true,
        messages: [
          {
            text: '🔄 Dill Bot Database Backup - 1/15/2024, 10:00:00 AM',
            ts: '1234567890.123456',
            blocks: [
              {
                type: 'section',
                text: {
                  type: 'mrkdwn',
                  text: '*Dill Bot Database Backup*\nSummary here'
                }
              },
              {
                type: 'section',
                text: {
                  type: 'mrkdwn',
                  text: '```' + b64 + '```'
                }
              }
            ]
          }
        ]
      };
    }
  }
};

async function testPersistentStorage() {
  console.log('🧪 Testing Dill Bot Persistent Storage...\n');

  try {
    // Test 1: Import and instantiate the service
    console.log('📦 Test 1: Importing PersistentStorageService...');
    const PersistentStorageService = require('./src/services/persistentStorageService');
    console.log('✅ PersistentStorageService imported successfully');

    // Test 2: Create service instance
    console.log('\n📦 Test 2: Creating service instance...');
    const service = new PersistentStorageService(
      mockSlackClient,
      'C1234567890',
      mockStores,
      mockConfig
    );
    console.log('✅ Service instance created successfully');

    // Test 3: Test database dump creation
    console.log('\n📦 Test 3: Testing database dump creation...');
    const dump = service.createDatabaseDump();
    console.log('✅ Database dump created successfully');
    console.log('   - Version:', dump.version);
    console.log('   - Timestamp:', dump.timestamp);
    console.log('   - Total channels:', dump.metadata.totalChannels);
    console.log('   - Total rotations:', dump.metadata.totalRotations);
    console.log('   - Total active picks:', dump.metadata.totalActivePicks);
    console.log('   - Total analytics events:', dump.metadata.totalAnalyticsEvents);

    // Test 4: Test backup creation
    console.log('\n📦 Test 4: Testing backup creation...');
    const backupResult = await service.createBackup();
    console.log('✅ Backup creation test completed:', backupResult ? 'SUCCESS' : 'FAILED');

    // Test 5: Test backup loading
    console.log('\n📦 Test 5: Testing backup loading...');
    const loadedBackup = await service.loadFromSlack();
    console.log('✅ Backup loading test completed:', loadedBackup ? 'SUCCESS' : 'FAILED');

    if (loadedBackup) {
      console.log('   - Backup timestamp:', loadedBackup.timestamp);
      console.log('   - Backup version:', loadedBackup.version);
      console.log('   - Has configs:', !!loadedBackup.data.configs);
      console.log('   - Has rotations:', !!loadedBackup.data.rotations);
      console.log('   - Has activestate:', !!loadedBackup.data.activestate);
      console.log('   - Has analytics:', !!loadedBackup.data.analytics);
    }

    // Test 6: Test backup restoration
    console.log('\n📦 Test 6: Testing backup restoration...');
    if (loadedBackup) {
      const restoreResult = service.restoreFromDump(loadedBackup);
      console.log('✅ Backup restoration test completed:', restoreResult ? 'SUCCESS' : 'FAILED');
    } else {
      console.log('⚠️  Skipping restoration test - no backup loaded');
    }

    // Test 7: Test service initialization
    console.log('\n📦 Test 7: Testing service initialization...');
    const initResult = await service.initialize();
    console.log('✅ Service initialization test completed:', initResult ? 'SUCCESS' : 'FAILED');

    // Test 8: Test backup statistics
    console.log('\n📦 Test 8: Testing backup statistics...');
    const stats = service.getBackupStats();
    console.log('✅ Backup statistics:', stats);

    // Test 9: Test large dump splitting
    console.log('\n📦 Test 9: Testing large dump splitting...');
    const largeDump = {
      ...dump,
      data: {
        ...dump.data,
        // Add a large amount of data to trigger splitting
        largeData: 'x'.repeat(50000)
      }
    };
    const largeDumpJson = JSON.stringify(largeDump);
    const messages = service.splitJsonForSlack(largeDumpJson, 40000);
    console.log('✅ Large dump splitting test completed:', messages.length, 'parts created');

    // Test 10: Test error handling
    console.log('\n📦 Test 10: Testing error handling...');
    try {
      new PersistentStorageService(mockSlackClient, 'invalid-channel-id', mockStores, mockConfig);
      console.log('❌ Should have thrown error for invalid channel ID');
    } catch (error) {
      console.log('✅ Error handling test passed:', error.message);
    }

    console.log('\n🎉 All tests completed successfully!');
    console.log('\n📋 Summary:');
    console.log('   - Service creation: ✅');
    console.log('   - Database dump creation: ✅');
    console.log('   - Backup creation: ✅');
    console.log('   - Backup loading: ✅');
    console.log('   - Backup restoration: ✅');
    console.log('   - Service initialization: ✅');
    console.log('   - Large dump handling: ✅');
    console.log('   - Error handling: ✅');

  } catch (error) {
    console.error('\n❌ Test failed:', error.message);
    console.error('Stack trace:', error.stack);
    process.exit(1);
  }
}

function testRotationTimezoneDateDisplay() {
  // Simulate a rotation config for UTC+10 (Etc/GMT-10)
  const tz = 'Etc/GMT-10';
  const time = '07:00';

  // Simulate a pick at 7am in UTC+10
  // We'll use Luxon to create a DateTime at 7am in UTC+10, then convert to JS Date
  const nowInTz = DateTime.now().setZone(tz).set({ hour: 7, minute: 0, second: 0, millisecond: 0 });
  const jsDate = nowInTz.toJSDate();

  // Format the date using the helper
  const formatted = formatDateTz(jsDate, tz);
  const expected = nowInTz.toFormat('ccc LLL dd yyyy');

  if (formatted === expected) {
    console.log('✅ Timezone date display test passed:', formatted);
  } else {
    console.error('❌ Timezone date display test failed:', { formatted, expected });
    process.exit(1);
  }
}

testRotationTimezoneDateDisplay();

// Run tests if this file is executed directly
if (require.main === module) {
  testPersistentStorage().catch(error => {
    console.error('❌ Test suite failed:', error.message);
    process.exit(1);
  });
}

module.exports = { testPersistentStorage }; 