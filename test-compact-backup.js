const PersistentStorageService = require('./src/services/persistentStorageService');

// Mock data for testing
const mockStores = {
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

// Create a mock service instance
const service = new PersistentStorageService(null, 'C1234567890', mockStores, {});

// Test the compact backup creation
console.log('Testing compact backup creation...\n');

const dump = service.createDatabaseDump();
const compactBackup = service.createCompactBackup(dump);

console.log('Compact Backup Output:');
console.log('======================');
console.log(compactBackup);
console.log('\n======================');
console.log(`Length: ${compactBackup.length} characters`);
console.log(`Within Slack limit (3000): ${compactBackup.length <= 3000 ? '✅ YES' : '❌ NO'}`);

// Test data hash creation
const dataHash = service.createDataHash(dump.data);
console.log(`Data Hash: ${dataHash}`);

// Test backup info extraction
const mockMessage = {
  blocks: [{
    type: 'section',
    text: {
      text: compactBackup
    }
  }]
};

const backupInfo = service.extractBackupInfo(mockMessage);
console.log('\nExtracted Backup Info:');
console.log(JSON.stringify(backupInfo, null, 2)); 