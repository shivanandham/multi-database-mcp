#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load database configuration
const configPath = path.join(__dirname, 'databases.json');
const databases = JSON.parse(fs.readFileSync(configPath, 'utf8'));

async function testPostgreSQLConnection(url, name) {
  const client = new Client({ connectionString: url });
  
  try {
    await client.connect();
    const result = await client.query('SELECT version()');
    console.log(`✅ ${name}: Connected successfully`);
    console.log(`   Version: ${result.rows[0].version.split(' ')[0]} ${result.rows[0].version.split(' ')[1]}`);
    return true;
  } catch (error) {
    console.log(`❌ ${name}: Connection failed`);
    console.log(`   Error: ${error.message}`);
    return false;
  } finally {
    await client.end();
  }
}

async function testAllConnections() {
  console.log('🔍 Testing database connections...\n');
  
  let allPassed = true;
  
  for (const db of databases.databases) {
    if (db.type === 'postgresql') {
      const success = await testPostgreSQLConnection(db.url, db.name);
      if (!success) allPassed = false;
    } else {
      console.log(`⚠️  ${db.name}: Unsupported database type '${db.type}'`);
      allPassed = false;
    }
  }
  
  console.log('\n' + (allPassed ? '✅ All connections successful!' : '❌ Some connections failed.'));
  return allPassed;
}

// Run the tests
testAllConnections().then(success => {
  process.exit(success ? 0 : 1);
}).catch(error => {
  console.error('Test failed:', error);
  process.exit(1);
});
