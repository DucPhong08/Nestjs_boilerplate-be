import './setup-e2e-env';
import { randomUUID } from 'node:crypto';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import autocannon from 'autocannon';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { MikroORM } from '@mikro-orm/core';
import * as bcrypt from 'bcrypt';
import { AppModule } from '@/app.module';
import { Role } from '@/common/constants/role.constant';
import { DB_ORMS } from '@/database/database.constants';
import { User } from '@/modules/users/entities/user.entity';
import { SettingKey } from '@/modules/settings/constants/setting-key.constant';

interface AuthLoginData {
  accessToken: string;
  user: { id: string };
}

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
}

interface BenchRow {
  route: string;
  requestsSent: number;
  status2xx: number;
  non2xx: number;
  rpsAvg: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  mainSqlPerReq: number;
  mainTxPerReq: number;
  logsSqlPerReq: number;
  logsTxPerReq: number;
}

interface KnexQueryEvent {
  sql: string;
}

interface KnexConnectionAccessor {
  getKnex(): {
    on(event: 'query', listener: (ev: KnexQueryEvent) => void): void;
    batchInsert(
      tableName: string,
      rows: Record<string, unknown>[],
      chunkSize?: number,
    ): Promise<unknown>;
    raw(
      sql: string,
      bindings?: readonly unknown[],
    ): Promise<{ rows: Record<string, string>[] }>;
  };
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return Number((sortedAsc[idx] ?? 0).toFixed(2));
}

function isTxCommand(sql: string): boolean {
  const s = sql.trim().toLowerCase();
  return (
    s === 'begin' ||
    s === 'commit' ||
    s === 'rollback' ||
    s.startsWith('savepoint ') ||
    s.startsWith('release savepoint ')
  );
}

function jestOrBenchDisableThrottler(): void {
  ThrottlerGuard.prototype.canActivate = () => Promise.resolve(true);
}

async function runAutocannonCase(params: {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string;
  body?: unknown;
  connections?: number;
  durationSec?: number;
}): Promise<{
  requestsSent: number;
  status2xx: number;
  non2xx: number;
  rpsAvg: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}> {
  const samples: number[] = [];
  const headers: Record<string, string> = {};
  if (params.token) headers.Authorization = `Bearer ${params.token}`;
  if (params.body !== undefined) headers['Content-Type'] = 'application/json';

  return new Promise((resolve, reject) => {
    const instance = autocannon(
      {
        url: params.url,
        method: params.method ?? 'GET',
        headers,
        body:
          params.body !== undefined ? JSON.stringify(params.body) : undefined,
        connections: params.connections ?? 10,
        duration: params.durationSec ?? 3,
      },
      (err, result) => {
        if (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        samples.sort((a, b) => a - b);
        resolve({
          requestsSent: result.requests.total,
          status2xx: result['2xx'],
          non2xx: result.non2xx,
          rpsAvg: Number(result.requests.average.toFixed(1)),
          p50Ms: percentile(samples, 50),
          p95Ms: percentile(samples, 95),
          p99Ms: percentile(samples, 99),
        });
      },
    );

    instance.on('response', (_client, statusCode, _resBytes, responseTime) => {
      if (statusCode >= 200 && statusCode < 300) {
        samples.push(responseTime);
      }
    });
  });
}

async function main(): Promise<void> {
  jestOrBenchDisableThrottler();
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleFixture.createNestApplication({ logger: false });

  const orms = app.get<MikroORM[]>(DB_ORMS);
  const [mainOrm, logsOrm] = orms;
  if (!mainOrm || !logsOrm) {
    throw new Error('Dual DB contexts (main, logs) must be initialized');
  }
  await mainOrm.schema.dropSchema();
  await logsOrm.schema.dropSchema();
  await mainOrm.schema.updateSchema();
  await logsOrm.schema.updateSchema();

  await app.init();
  await app.listen(0, '127.0.0.1');

  const server = app.getHttpServer() as Server;
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Ranh giới ORM: truy cập Knex bên dưới AbstractSqlConnection của main context
  const mainKnex = (
    mainOrm.em.getConnection() as unknown as KnexConnectionAccessor
  ).getKnex();
  // Ranh giới ORM: truy cập Knex bên dưới AbstractSqlConnection của logs context
  const logsKnex = (
    logsOrm.em.getConnection() as unknown as KnexConnectionAccessor
  ).getKnex();

  // 1. Seed 10,000 users + 100,000 audit_logs vào DB test local
  console.log('Seeding 10,000 users and 100,000 audit_logs...');
  const seedStart = Date.now();
  const passwordHash = await bcrypt.hash('Password123!', 4);
  const now = new Date();

  const userRows: Record<string, unknown>[] = [];
  let sampleUserId = '';
  for (let i = 0; i < 10_000; i += 1) {
    const id = randomUUID();
    if (i === 5_000) sampleUserId = id;
    userRows.push({
      id,
      email: `seed.user.${String(i).padStart(5, '0')}@bench.local`,
      first_name: i % 5 === 0 ? 'Nguyen' : `First${i % 100}`,
      last_name: `Last${i % 200}`,
      password: passwordHash,
      role: i % 20 === 0 ? Role.ADMIN : Role.USER,
      provider: 'local',
      is_active: true,
      failed_login_attempts: 0,
      created_at: new Date(now.getTime() - i * 1000),
      updated_at: now,
      deleted_at: i % 50 === 49 ? now : null,
    });
  }
  await mainKnex.batchInsert('users', userRows, 1000);

  const actions = ['CREATE', 'UPDATE', 'DELETE', 'LOGIN_SUCCESS', 'LOGOUT'];
  let sampleAuditId = '';
  const auditBatchSize = 2500;
  for (let offset = 0; offset < 100_000; offset += auditBatchSize) {
    const batch: Record<string, unknown>[] = [];
    for (let j = 0; j < auditBatchSize; j += 1) {
      const idx = offset + j;
      const id = randomUUID();
      if (idx === 50_000) sampleAuditId = id;
      batch.push({
        id,
        action: actions[idx % actions.length],
        entity_type: idx % 2 === 0 ? 'user' : 'setting',
        entity_id: sampleUserId,
        u_id: `uid-${idx % 500}`,
        u_email: `seed.user.${String(idx % 10_000).padStart(5, '0')}@bench.local`,
        ip_address: '127.0.0.1',
        user_agent: 'autocannon-p0',
        endpoint: '/users',
        method: 'POST',
        request_type: 'http',
        description: `Seeded audit row ${idx}`,
        created_at: new Date(now.getTime() - idx * 500),
        updated_at: now,
      });
    }
    await logsKnex.batchInsert('audit_logs', batch, 1000);
  }
  console.log(`Seed completed in ${Date.now() - seedStart}ms.`);

  // 2. Tạo tài khoản ADMIN + USER thực để lấy JWT cho benchmark
  const regAdminRes = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'bench.admin@bench.local',
      password: 'Password123!',
      firstName: 'Bench',
      lastName: 'Admin',
    }),
  });
  const regAdminJson = (await regAdminRes.json()) as ApiEnvelope<AuthLoginData>;
  await mainOrm.em
    .fork()
    .nativeUpdate(
      User,
      { id: regAdminJson.data.user.id },
      { role: Role.ADMIN },
    );

  const loginAdminRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'bench.admin@bench.local',
      password: 'Password123!',
    }),
  });
  const adminToken = (
    (await loginAdminRes.json()) as ApiEnvelope<AuthLoginData>
  ).data.accessToken;

  const regUserRes = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'bench.user@bench.local',
      password: 'Password123!',
      firstName: 'Bench',
      lastName: 'User',
    }),
  });
  const userToken = ((await regUserRes.json()) as ApiEnvelope<AuthLoginData>)
    .data.accessToken;

  // Seed 1 setting trước để GET /settings/key/:key đọc bản ghi thật
  await fetch(
    `${baseUrl}/settings/key/${SettingKey.MAINTENANCE_SETTINGS}/value`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        value: {
          scheduledStart: '2026-12-06T00:00:00.000Z',
          scheduledEnd: '2026-12-06T02:00:00.000Z',
          titleVi: 'Bảo trì',
          titleEn: 'Maintenance',
          enabled: false,
        },
      }),
    },
  );

  // 3. Gắn bộ đếm SQL trên Knex để đo số query/request thực tế
  let mainSql = 0;
  let mainTx = 0;
  let logsSql = 0;
  let logsTx = 0;

  mainKnex.on('query', (ev: KnexQueryEvent) => {
    if (isTxCommand(ev.sql)) mainTx += 1;
    else mainSql += 1;
  });
  logsKnex.on('query', (ev: KnexQueryEvent) => {
    if (isTxCommand(ev.sql)) logsTx += 1;
    else logsSql += 1;
  });

  const countSingleCall = async (
    method: string,
    path: string,
    token?: string,
    body?: unknown,
  ) => {
    // Chờ queue audit của lượt trước lắng xuống
    await new Promise((r) => setTimeout(r, 50));
    mainSql = 0;
    mainTx = 0;
    logsSql = 0;
    logsTx = 0;
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`${method} ${path} failed with status ${res.status}`);
    }
    await new Promise((r) => setTimeout(r, 60));
    return { mainSql, mainTx, logsSql, logsTx };
  };

  const cases: Array<{
    label: string;
    method: 'GET' | 'POST' | 'PUT' | 'PATCH';
    path: string;
    token?: string;
    body?: unknown;
    connections?: number;
  }> = [
    {
      label: 'GET /monitoring/health',
      method: 'GET',
      path: '/monitoring/health',
    },
    {
      label: 'GET /auth/me',
      method: 'GET',
      path: '/auth/me',
      token: userToken,
    },
    {
      label: 'POST /auth/login',
      method: 'POST',
      path: '/auth/login',
      body: { email: 'bench.user@bench.local', password: 'Password123!' },
      connections: 5,
    },
    {
      label: 'GET /users?page=1&limit=20',
      method: 'GET',
      path: '/users?page=1&limit=20',
      token: adminToken,
    },
    {
      label: 'GET /users (filter role=admin & sort=-createdAt)',
      method: 'GET',
      path: '/users?page=1&limit=20&sort=-createdAt&filter[role]=admin',
      token: adminToken,
    },
    {
      label: 'GET /users/many?limit=100',
      method: 'GET',
      path: '/users/many?limit=100',
      token: adminToken,
    },
    {
      label: 'GET /users/:id',
      method: 'GET',
      path: `/users/${sampleUserId}`,
      token: adminToken,
    },
    {
      label: 'PATCH /users/profile',
      method: 'PATCH',
      path: '/users/profile',
      token: userToken,
      body: { firstName: 'UpdatedBench' },
    },
    {
      label: 'PUT /users/:id',
      method: 'PUT',
      path: `/users/${sampleUserId}`,
      token: adminToken,
      body: { firstName: 'AdminEdited' },
    },
    {
      label: 'GET /settings/key/:key',
      method: 'GET',
      path: `/settings/key/${SettingKey.MAINTENANCE_SETTINGS}`,
      token: adminToken,
    },
    {
      label: 'PUT /settings/key/:key/value',
      method: 'PUT',
      path: `/settings/key/${SettingKey.MAINTENANCE_SETTINGS}/value`,
      token: adminToken,
      body: {
        value: {
          scheduledStart: '2026-12-06T00:00:00.000Z',
          scheduledEnd: '2026-12-06T02:00:00.000Z',
          titleVi: 'Bảo trì cập nhật',
          titleEn: 'Updated Maintenance',
          enabled: false,
        },
      },
    },
    {
      label: 'GET /audit-logs?page=1&limit=20 (100k rows)',
      method: 'GET',
      path: '/audit-logs?page=1&limit=20',
      token: adminToken,
    },
    {
      label: 'GET /audit-logs/:id',
      method: 'GET',
      path: `/audit-logs/${sampleAuditId}`,
      token: adminToken,
    },
  ];

  const results: BenchRow[] = [];
  for (const c of cases) {
    const q = await countSingleCall(c.method, c.path, c.token, c.body);
    const bench = await runAutocannonCase({
      url: `${baseUrl}${c.path}`,
      method: c.method,
      token: c.token,
      body: c.body,
      connections: c.connections ?? 10,
      durationSec: 3,
    });
    if (bench.non2xx > 0 || bench.status2xx === 0) {
      throw new Error(
        `Benchmark ${c.label} had non-2xx responses: 2xx=${bench.status2xx}, non2xx=${bench.non2xx}`,
      );
    }
    results.push({
      route: c.label,
      ...bench,
      mainSqlPerReq: q.mainSql,
      mainTxPerReq: q.mainTx,
      logsSqlPerReq: q.logsSql,
      logsTxPerReq: q.logsTx,
    });
  }

  // 4. Chạy EXPLAIN (ANALYZE, BUFFERS) trên tập dữ liệu 10k users & 100k audit_logs hiện tại
  const explainUsersPage = await mainKnex.raw(
    'EXPLAIN (ANALYZE, BUFFERS) SELECT "u0".* FROM "users" AS "u0" WHERE "u0"."role" = ? AND "u0"."deleted_at" IS NULL ORDER BY "u0"."created_at" DESC LIMIT 20 OFFSET 0',
    ['admin'],
  );
  const explainUsersCount = await mainKnex.raw(
    'EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) AS "count" FROM "users" AS "u0" WHERE "u0"."role" = ? AND "u0"."deleted_at" IS NULL',
    ['admin'],
  );
  const explainAuditPage = await logsKnex.raw(
    'EXPLAIN (ANALYZE, BUFFERS) SELECT "a0".* FROM "audit_logs" AS "a0" ORDER BY "a0"."created_at" DESC LIMIT 20 OFFSET 0',
  );
  const explainAuditCount = await logsKnex.raw(
    'EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) AS "count" FROM "audit_logs" AS "a0"',
  );

  console.log('\n=== P0_AUTOCANNON_BENCHMARK_JSON ===');
  console.log(JSON.stringify(results, null, 2));

  console.log('\n=== P0_EXPLAIN_PLANS ===');
  console.log(
    '-- users page (role=admin, deleted_at is null, order by created_at desc limit 20):',
  );
  console.log(explainUsersPage.rows.map((r) => r['QUERY PLAN']).join('\n'));
  console.log('-- users count (role=admin, deleted_at is null):');
  console.log(explainUsersCount.rows.map((r) => r['QUERY PLAN']).join('\n'));
  console.log(
    '-- audit_logs page (deleted_at is null, order by created_at desc limit 20):',
  );
  console.log(explainAuditPage.rows.map((r) => r['QUERY PLAN']).join('\n'));
  console.log('-- audit_logs count (deleted_at is null):');
  console.log(explainAuditCount.rows.map((r) => r['QUERY PLAN']).join('\n'));

  await app.close();
  for (const orm of orms) {
    if (await orm.isConnected()) {
      await orm.close(true);
    }
  }
}

main().catch((err) => {
  console.error('BENCHMARK_FAILED:', err);
  process.exit(1);
});
