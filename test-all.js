#!/usr/bin/env node

const { spawn } = require('child_process');
const path = require('path');

const tests = [
  { name: 'Persistent Storage', file: 'test-persistent-storage.js' },
  { name: 'Compact Backup', file: 'test-compact-backup.js' },
  { name: 'Connection', file: 'test-connection.js' }
];

const results = [];

function runTest(test, cb) {
  const proc = spawn('node', [path.join(__dirname, test.file)], { stdio: 'pipe' });
  let output = '';
  let error = '';

  proc.stdout.on('data', (data) => {
    output += data.toString();
    process.stdout.write(`[${test.name}] ${data}`);
  });
  proc.stderr.on('data', (data) => {
    error += data.toString();
    process.stderr.write(`[${test.name} ERROR] ${data}`);
  });
  proc.on('close', (code) => {
    results.push({
      name: test.name,
      file: test.file,
      code,
      output,
      error
    });
    cb();
  });
}

function runAllTests(tests, i = 0) {
  if (i >= tests.length) {
    // All done, print summary
    console.log('\n==================== TEST SUMMARY ====================');
    let allPassed = true;
    results.forEach((result) => {
      const status = result.code === 0 ? '\u2705 PASSED' : '\u274C FAILED';
      if (result.code !== 0) allPassed = false;
      console.log(`${status} - ${result.name} (${result.file})`);
    });
    console.log('======================================================');
    process.exit(allPassed ? 0 : 1);
    return;
  }
  runTest(tests[i], () => runAllTests(tests, i + 1));
}

runAllTests(tests); 