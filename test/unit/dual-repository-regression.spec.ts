import 'reflect-metadata';
import { Injectable } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { MikroORM } from '@mikro-orm/core';
import { MongoDriver } from '@mikro-orm/mongodb';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import configuration from '@/config/configuration';
import type { BaseRecord } from '@/common/entity/base.entity';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import {
  MonitoringController,
  MonitoringModule,
} from '@/infra/monitoring/monitoring.controller';
import {
  type BaseRepository,
  repoToken,
} from '@/infra/repositories/common/repository';
import {
  PG_POOL_LOGS,
  PG_POOL_MAIN,
  type PgPool,
  type PgQueryResult,
} from '@/infra/repositories/postgres/postgres.module';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import { DatabaseModule } from '@/infra/repositories/database.module';
import { toEntitySchema } from '@/infra/repositories/mikro-orm/entity-schema';
import { getMikroORMToken } from '@/infra/repositories/mikro-orm/orm.module';
import { OrmRepository } from '@/infra/repositories/mikro-orm/orm.repository';
import { AuditLogsModule } from '@/modules/audit-logs/audit-logs.module';
import { AuditLog } from '@/modules/audit-logs/entities/audit-log.entity';
import { Setting } from '@/modules/settings/entities/setting.entity';
import { SettingsModule } from '@/modules/settings/settings.module';
import { User } from '@/modules/users/entities/user.entity';

@EntityMeta({
  table: 'reg_probe_items',
  softDelete: false,
  timestamps: false,
  autoGenerateId: false,
})
class RegProbeItem implements BaseRecord {
  id!: string;

  @Field({ primary: true })
  itemCode!: string;

  @Field({ nullable: true })
  status?: string;
}

function makeStubPool(): PgPool {
  return {
    query: jest.fn(() =>
      Promise.resolve({ rows: [], rowCount: 0 } as PgQueryResult),
    ) as PgPool['query'],
    connect: jest.fn(),
    end: jest.fn().mockResolvedValue(undefined),
  };
}

function matchesMockWhere(
  row: Record<string, unknown>,
  where: unknown,
): boolean {
  if (typeof where !== 'object' || where === null) return false;
  for (const [key, val] of Object.entries(where as Record<string, unknown>)) {
    if (key === '$and' && Array.isArray(val)) {
      if (!val.every((sub) => matchesMockWhere(row, sub))) return false;
      continue;
    }
    if (key === '$or' && Array.isArray(val)) {
      if (!val.some((sub) => matchesMockWhere(row, sub))) return false;
      continue;
    }
    if (typeof val === 'object' && val !== null && '$eq' in val) {
      if (row[key] !== (val as { $eq: unknown }).$eq) return false;
      continue;
    }
    if (row[key] !== val) return false;
  }
  return true;
}

describe('Dual Repository Gate-2 Regression Probes', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('DatabaseModule.forRoot({ driver: "orm", enableOrm: true }) phải compile được với NestJS TestingModule (không ném UnknownExportException)', async () => {
    delete process.env.REDIS_HOST;
    const mainOrm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [toEntitySchema(User)],
      dbName: 'reg_main',
      connect: false,
    });
    const logsOrm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [toEntitySchema(AuditLog)],
      dbName: 'reg_logs',
      connect: false,
    });

    try {
      const mod = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [configuration],
          }),
          DatabaseModule.forRoot({ driver: 'orm', enableOrm: true }),
        ],
      })
        .overrideProvider(PG_POOL_MAIN)
        .useValue(makeStubPool())
        .overrideProvider(PG_POOL_LOGS)
        .useValue(makeStubPool())
        .overrideProvider(getMikroORMToken('main'))
        .useValue(mainOrm)
        .overrideProvider(getMikroORMToken('logs'))
        .useValue(logsOrm)
        .compile();

      expect(mod.get(getMikroORMToken('main'))).toBe(mainOrm);
      await mod.close();
    } finally {
      await mainOrm.close(true);
      await logsOrm.close(true);
    }
  });

  it('OrmRepository.updateOne không được ném 404 RECORD_NOT_FOUND khi where chứa PK kèm field hoặc scope bị thay đổi bởi payload update', async () => {
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [toEntitySchema(RegProbeItem)],
      dbName: 'reg_update_one',
      connect: false,
    });

    try {
      const rows = new Map<string, Record<string, unknown>>([
        ['K1', { itemCode: 'K1', status: 'active' }],
        ['K2', { itemCode: 'K2', status: 'active' }],
      ]);
      const fork = orm.em.fork({ clear: true });
      jest.spyOn(fork, 'findOne').mockImplementation((_entity, where) => {
        for (const row of rows.values()) {
          if (matchesMockWhere(row, where)) {
            return Promise.resolve({ ...row } as never);
          }
        }
        return Promise.resolve(null);
      });
      jest
        .spyOn(fork, 'nativeUpdate')
        .mockImplementation((_entity, where, data) => {
          let count = 0;
          for (const row of rows.values()) {
            if (matchesMockWhere(row, where)) {
              Object.assign(row, data as Record<string, unknown>);
              count += 1;
            }
          }
          return Promise.resolve(count);
        });
      jest.spyOn(orm.em, 'fork').mockReturnValue(fork);

      @Injectable()
      class RegProbeOrmRepo extends OrmRepository<RegProbeItem> {
        constructor() {
          super(orm.em, RegProbeItem);
        }
      }
      const repo = new RegProbeOrmRepo();

      const r1 = await repo.updateOne(
        { itemCode: 'K1', status: 'active' },
        { status: 'inactive' },
      );
      expect(r1).toMatchObject({ itemCode: 'K1', status: 'inactive' });

      const r2 = await repo.updateOne(
        { itemCode: 'K2' },
        { status: 'inactive' },
        { scope: { status: 'active' } },
      );
      expect(r2).toMatchObject({ itemCode: 'K2', status: 'inactive' });
    } finally {
      await orm.close(true);
    }
  });

  it('Dual-DB (main PostgreSQL + logs MongoDB): PostgresModule không sập ở PG_POOL_LOGS, AuditLog tự động gắn OrmRepository(MongoDriver) và MonitoringController.ready kiểm tra cả 2 DB', async () => {
    delete process.env.REDIS_HOST;
    process.env.DB_MAIN_DRIVER = 'postgresql';
    process.env.DB_MAIN_URI = '';
    process.env.DB_LOGS_DRIVER = 'mongodb';
    process.env.DB_LOGS_URI = 'mongodb://localhost:27017/dual_logs_test';

    const mainOrm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [toEntitySchema(Setting)],
      dbName: 'dual_main_pg',
      connect: false,
    });
    const logsOrm = await MikroORM.init({
      driver: MongoDriver,
      entities: [toEntitySchema(AuditLog, { isMongo: true })],
      clientUrl: 'mongodb://localhost:27017/dual_logs_test',
      connect: false,
    });

    try {
      const mainPool = makeStubPool();
      (mainPool.query as jest.Mock).mockResolvedValue({
        rows: [{ '?column?': 1 }],
        rowCount: 1,
      });
      const logsConnectedSpy = jest
        .spyOn(logsOrm.em.getConnection(), 'isConnected')
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      // Không override PG_POOL_LOGS để xác nhận factory thật trả undefined thay vì ném lỗi MongoDB
      const mod = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [configuration],
          }),
          DatabaseModule.forRoot(),
          SettingsModule,
          AuditLogsModule,
          MonitoringModule,
        ],
      })
        .overrideProvider(PG_POOL_MAIN)
        .useValue(mainPool)
        .overrideProvider(getMikroORMToken('main'))
        .useValue(mainOrm)
        .overrideProvider(getMikroORMToken('logs'))
        .useValue(logsOrm)
        .compile();

      expect(mod.get<PgPool | undefined>(PG_POOL_LOGS)).toBeUndefined();
      expect(
        mod.get<BaseRepository<Setting>>(repoToken(Setting)),
      ).toBeInstanceOf(RawRepository);
      expect(
        mod.get<BaseRepository<AuditLog>>(repoToken(AuditLog)),
      ).toBeInstanceOf(OrmRepository);

      const monitor = mod.get(MonitoringController);
      await expect(monitor.ready()).resolves.toMatchObject({
        status: 'ready',
        databases: { main: 'up', logs: 'up' },
      });
      await expect(monitor.ready()).rejects.toMatchObject({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(logsConnectedSpy).toHaveBeenCalledTimes(2);
      await mod.close();
    } finally {
      await mainOrm.close(true);
      await logsOrm.close(true);
    }
  });
});
