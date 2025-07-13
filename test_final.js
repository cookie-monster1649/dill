// Final test to verify cron expressions work with the cron library
const { CronJob } = require('cron');

const WEEKDAY_MAP = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };

// Test configuration
const testConfig = {
  days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  time: '08:00',
  postWeeklySummary: true,
  summaryOnlyOnMondays: true
};

function testCronExpressions() {
  console.log('Testing cron expressions with the cron library...\n');
  
  const [h, m] = testConfig.time.split(':');
  
  // Test pick job cron expression - for multiple days, use range format
  const pickDays = testConfig.days.map(d => WEEKDAY_MAP[d]).sort((a, b) => a - b);
  const pickCronExpr = `${m} ${h} * * ${pickDays[0]}-${pickDays[pickDays.length - 1]}`;
  console.log('Pick job cron expression (range):', pickCronExpr);
  
  // Alternative: use comma-separated for specific days
  const pickCronExpr2 = `${m} ${h} * * ${pickDays.join(',')}`;
  console.log('Pick job cron expression (comma):', pickCronExpr2);
  
  // Test summary job cron expression with summaryOnlyOnMondays = true
  const summaryDays = testConfig.summaryOnlyOnMondays ? WEEKDAY_MAP['mon'] : testConfig.days.map(d => WEEKDAY_MAP[d]).join(',');
  const summaryCronExpr = `${m} ${h} * * ${summaryDays}`;
  console.log('Summary job cron expression (Mondays only):', summaryCronExpr);
  
  // Test summary job cron expression with summaryOnlyOnMondays = false
  const testConfig2 = { ...testConfig, summaryOnlyOnMondays: false };
  const summaryDays2 = testConfig2.summaryOnlyOnMondays ? WEEKDAY_MAP['mon'] : testConfig2.days.map(d => WEEKDAY_MAP[d]).join(',');
  const summaryCronExpr2 = `${m} ${h} * * ${summaryDays2}`;
  console.log('Summary job cron expression (all days):', summaryCronExpr2);
  
  console.log('\nTesting if cron library can parse these expressions...');
  
  try {
    // Test pick job (range format)
    const pickJob = new CronJob(pickCronExpr, () => {}, null, false, 'UTC');
    console.log('✅ Pick job cron expression (range) is valid');
    pickJob.stop();
    
    // Test pick job (comma format)
    const pickJob2 = new CronJob(pickCronExpr2, () => {}, null, false, 'UTC');
    console.log('✅ Pick job cron expression (comma) is valid');
    pickJob2.stop();
    
    // Test summary job (Mondays only)
    const summaryJob = new CronJob(summaryCronExpr, () => {}, null, false, 'UTC');
    console.log('✅ Summary job cron expression (Mondays only) is valid');
    summaryJob.stop();
    
    // Test summary job (all days)
    const summaryJob2 = new CronJob(summaryCronExpr2, () => {}, null, false, 'UTC');
    console.log('✅ Summary job cron expression (all days) is valid');
    summaryJob2.stop();
    
    console.log('\n🎉 All cron expressions are working correctly!');
  } catch (error) {
    console.error('❌ Cron expression error:', error.message);
  }
}

testCronExpressions(); 