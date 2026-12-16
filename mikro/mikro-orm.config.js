const fs = require('node:fs');
const path = require('node:path');

const envPath = path.resolve(__dirname, '../.env');
if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const { defineConfig } = require('@mikro-orm/core');
const { MongoDriver } = require('@mikro-orm/mongodb');
const { DB_CONTEXTS } = require('../dist/infra/repositories/common/repository');
const {
  databaseOptions,
} = require('../dist/infra/repositories/mikro-orm/orm.module');

const modulesDir = path.resolve(__dirname, '../dist/modules');
if (fs.existsSync(modulesDir)) {
  for (const mod of fs.readdirSync(modulesDir)) {
    const entitiesDir = path.join(modulesDir, mod, 'entities');
    if (!fs.existsSync(entitiesDir)) continue;
    for (const file of fs.readdirSync(entitiesDir)) {
      if (file.endsWith('.entity.js')) {
        require(path.join(entitiesDir, file));
      }
    }
  }
}

const contextName = process.env.MIKRO_ORM_CLI_CONTEXT ?? DB_CONTEXTS.MAIN;
const options = databaseOptions(contextName);

if (options.driver === MongoDriver) {
  throw new Error(
    `CLI migrations cần SQL. Context "${contextName}" đang dùng MongoDB.`,
  );
}

module.exports = defineConfig({ ...options, preferTs: false });
