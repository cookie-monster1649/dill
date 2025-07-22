const PersistentStorageService = require('./src/services/persistentStorageService');
const { getNextOccurrences } = require('./src/utils/dateHelpers');

describe('Compact Backup', () => {
  let service;
  let mockStores;

  beforeEach(() => {
    mockStores = {
      configStore: {
        data: {
          'C1234567890': {
            'retro': { schedule: '0 10 * * 1', timezone: 'Etc/GMT-10' },
            'sweep': { schedule: '0 11 * * 1,2,3,4,5', timezone: 'Etc/GMT-10' }
          },
          'C0987654321': {
            'next': { schedule: '0 2 * * 1,2,3,4,5', timezone: 'Etc/GMT-10' }
          }
        }
      },
      queueStore: {
        data: {
          'C1234567890': {
            'retro': { queue: ['user1', 'user2', 'user3'], currentIndex: 0 },
            'sweep': { queue: ['user4', 'user5'], currentIndex: 1 }
          },
          'C0987654321': {
            'next': { queue: ['user6', 'user7', 'user8'], currentIndex: 2 }
          }
        }
      },
      stateStore: {
        data: {
          'C1234567890': {
            'retro_1234567890.123': { pickedUser: 'user1', timestamp: Date.now() },
            'sweep_1234567890.124': { pickedUser: 'user5', timestamp: Date.now() }
          }
        }
      },
      analyticsService: {
        analyticsStore: {
          data: {
            events: {
              '2024-01-15': [
                { type: 'pick', user: 'user1', rotation: 'retro', channel: 'C1234567890' },
                { type: 'pick', user: 'user5', rotation: 'sweep', channel: 'C1234567890' }
              ],
              '2024-01-16': [
                { type: 'pick', user: 'user6', rotation: 'next', channel: 'C0987654321' }
              ]
            }
          }
        }
      }
    };
    service = new PersistentStorageService(null, 'C1234567890', mockStores, {});
  });

  test('creates a compact backup within Slack limit', () => {
    const dump = service.createDatabaseDump();
    const compactBackup = service.createCompactBackup(dump);
    expect(typeof compactBackup).toBe('string');
    expect(compactBackup.length).toBeLessThanOrEqual(3000);
  });

  test('creates a data hash', () => {
    const dump = service.createDatabaseDump();
    const dataHash = service.createDataHash(dump.data);
    expect(typeof dataHash).toBe('string');
    expect(dataHash.length).toBeGreaterThan(0);
  });

  test('extracts backup info from message', () => {
    const dump = service.createDatabaseDump();
    const compactBackup = service.createCompactBackup(dump);
    const mockMessage = {
      blocks: [{
        type: 'section',
        text: { text: compactBackup }
      }]
    };
    const backupInfo = service.extractBackupInfo(mockMessage);
    expect(backupInfo).toBeDefined();
    expect(typeof backupInfo).toBe('object');
  });

  test('getNextOccurrences returns correct pick dates', () => {
    const cfg = {
      days: ['mon', 'wed', 'fri'],
      time: '09:00',
      tz: 'Etc/GMT',
      frequency: 'weekly',
      startDate: '2025-07-21T00:00:00.000Z'
    };
    const anchorDate = new Date('2025-07-22T00:00:00.000Z'); // Tuesday
    const occurrences = getNextOccurrences(cfg, 3, anchorDate);
    expect(occurrences.length).toBe(3);
    expect(occurrences[0].toISOString().startsWith('2025-07-23')).toBe(true); // Wednesday
    expect(occurrences[1].toISOString().startsWith('2025-07-25')).toBe(true); // Friday
    expect(occurrences[2].toISOString().startsWith('2025-07-28')).toBe(true); // Next Monday
  });
}); 