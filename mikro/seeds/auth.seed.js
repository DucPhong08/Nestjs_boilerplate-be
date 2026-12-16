const fs = require('node:fs');
const path = require('node:path');

const envPath = path.resolve(__dirname, '../../.env');
if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const { MikroORM } = require('@mikro-orm/core');
const bcrypt = require('bcrypt');
const {
  DB_CONTEXTS,
} = require('../../dist/infra/repositories/common/repository');
const {
  databaseOptions,
} = require('../../dist/infra/repositories/mikro-orm/orm.module');
const { Role } = require('../../dist/common/constants');
const { AuthProvider } = require('../../dist/modules/auth/auth.types');
const { User } = require('../../dist/modules/users/entities/user.entity');

async function seedAuthData(em) {
  const adminEmail = 'admin@example.com';
  const existingAdmin = await em.findOne(
    User,
    { email: adminEmail },
    { filters: { softDelete: false } },
  );

  if (!existingAdmin) {
    const hashedPassword = await bcrypt.hash('Admin@123', 10);
    const admin = em.create(User, {
      email: adminEmail,
      firstName: 'System',
      lastName: 'Admin',
      password: hashedPassword,
      role: Role.ADMIN,
      isActive: true,
      provider: AuthProvider.LOCAL,
    });
    em.persist(admin);
    await em.flush();
  }
}

async function run() {
  const orm = await MikroORM.init(databaseOptions(DB_CONTEXTS.MAIN));

  try {
    await seedAuthData(orm.em.fork());
  } finally {
    await orm.close(true);
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { seedAuthData };
