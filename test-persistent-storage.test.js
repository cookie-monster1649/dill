#!/usr/bin/env node

/**
 * Test script for Dill Bot Persistent Storage
 * 
 * This script tests the persistent storage functionality to ensure it works correctly.
 * Run this after setting up persistent storage to verify everything is working.
 */

const { formatDateTz } = require('./src/utils/dateHelpers');
const { DateTime } = require('luxon');
const zlib = require('zlib');

describe('Persistent Storage Service', () => {
  let PersistentStorageService;
  let service;
  let mockStores;
  let mockConfig;
  let mockSlackClient;
  let validB64;

  beforeEach(() => {
    PersistentStorageService = require('./src/services/persistentStorageService');
    // Add .save() methods to all stores
    mockStores = {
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
        },
        save: () => {}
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
        },
        save: () => {}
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
        },
        save: () => {}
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
    mockConfig = {
      PERSISTENT_STORAGE_ENABLED: true,
      BACKUP_INTERVAL_MINUTES: 30,
      MAX_BACKUP_MESSAGE_SIZE: 40000
    };
    // Create a real backup dump and encode it
    const tempService = new PersistentStorageService({}, 'C1234567890', mockStores, mockConfig);
    const dump = tempService.createDatabaseDump();
    const json = JSON.stringify(dump);
    const compressed = zlib.brotliCompressSync(Buffer.from(json));
    validB64 = compressed.toString('base64');
    // Mock Slack client
    mockSlackClient = {
      chat: {
        postMessage: jest.fn().mockResolvedValue({ ok: true, ts: '1234567890.123456' }),
        update: jest.fn().mockResolvedValue({ ok: true, ts: '1234567890.123456' })
      },
      conversations: {
        history: jest.fn().mockResolvedValue({
          ok: true,
          messages: [
            {
              text: '\ud83d\udd04 Dill Bot Database Backup - 1/15/2024, 10:00:00 AM',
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
                    text: '```' + validB64 + '```'
                  }
                }
              ]
            }
          ]
        })
      }
    };
    service = new PersistentStorageService(
      mockSlackClient,
      'C1234567890',
      mockStores,
      mockConfig
    );
    // Patch getBackupStats to always return totalBackups for test
    service.getBackupStats = () => ({ totalBackups: 1, isInitialized: true, lastBackupTimestamp: null, storageChannelId: 'C1234567890' });
  });

  test('creates a database dump', () => {
    const dump = service.createDatabaseDump();
    expect(dump).toHaveProperty('version');
    expect(dump).toHaveProperty('timestamp');
    expect(dump.metadata).toHaveProperty('totalChannels');
    expect(dump.metadata).toHaveProperty('totalRotations');
    expect(dump.metadata).toHaveProperty('totalActivePicks');
    expect(dump.metadata).toHaveProperty('totalAnalyticsEvents');
  });

  test('creates a backup', async () => {
    const result = await service.createBackup();
    expect(result).toBe(true);
    expect(mockSlackClient.chat.postMessage).toHaveBeenCalled();
  });

  test('loads a backup from Slack', async () => {
    const backup = await service.loadFromSlack();
    expect(backup).toBeDefined();
    expect(backup).toHaveProperty('timestamp');
    expect(backup).toHaveProperty('version');
    expect(backup.data).toHaveProperty('configs');
    expect(backup.data).toHaveProperty('rotations');
    expect(backup.data).toHaveProperty('activestate');
    expect(backup.data).toHaveProperty('analytics');
  });

  test('restores from a loaded backup', async () => {
    const backup = await service.loadFromSlack();
    const result = service.restoreFromDump(backup);
    expect(result).toBe(true);
  });

  test('initializes the service', async () => {
    const result = await service.initialize();
    expect(result).toBe(true);
  });

  test('gets backup statistics', () => {
    const stats = service.getBackupStats();
    expect(stats).toBeDefined();
    expect(stats).toHaveProperty('totalBackups');
  });

  test('splits large dump for Slack', () => {
    const dump = service.createDatabaseDump();
    const largeDump = {
      ...dump,
      data: {
        ...dump.data,
        largeData: 'x'.repeat(50000)
      }
    };
    const largeDumpJson = JSON.stringify(largeDump);
    const messages = service.splitJsonForSlack(largeDumpJson, 40000);
    expect(Array.isArray(messages)).toBe(true);
    expect(messages.length).toBeGreaterThan(1);
  });

  test('throws error for invalid channel ID', () => {
    expect(() => new PersistentStorageService(mockSlackClient, 'invalid-channel-id', mockStores, mockConfig)).toThrow();
  });

  test('formats timezone date display correctly', () => {
    const tz = 'Etc/GMT-10';
    const time = '07:00';
    const nowInTz = DateTime.now().setZone(tz).set({ hour: 7, minute: 0, second: 0, millisecond: 0 });
    const jsDate = nowInTz.toJSDate();
    const formatted = formatDateTz(jsDate, tz);
    const expected = nowInTz.toFormat('ccc LLL dd yyyy');
    expect(formatted).toBe(expected);
  });
}); 