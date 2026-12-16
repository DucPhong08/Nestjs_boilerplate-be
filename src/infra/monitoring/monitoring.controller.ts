import { Controller, Get, Inject, Module, Optional } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@/common/constants';
import { Authorize, Public } from '@/common/decorators';
import { AppError } from '@/common/errors/app.error';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';
import {
  DB_ORMS,
  ORM_CONTEXT_NAMES,
} from '@/infra/repositories/common/repository';
import {
  PG_POOLS,
  type PgPool,
} from '@/infra/repositories/postgres/postgres.module';

interface OrmConnectionHandle {
  em: {
    getPlatform?: () => {
      usesDifferentSerializedPrimaryKey?: () => boolean;
    };
    getConnection(): {
      isConnected?: () => Promise<boolean>;
      execute?: (sql: string) => Promise<unknown>;
      getDb?: () => unknown;
    };
  };
}

async function checkPgPool(pool: PgPool): Promise<'up' | 'down'> {
  try {
    await pool.query('SELECT 1');
    return 'up';
  } catch {
    return 'down';
  }
}

async function checkOrmHandle(
  orm: OrmConnectionHandle,
): Promise<'up' | 'down'> {
  try {
    const conn = orm.em.getConnection();
    const isMongo = Boolean(
      orm.em.getPlatform?.()?.usesDifferentSerializedPrimaryKey?.() ||
      typeof conn.getDb === 'function',
    );
    if (isMongo) {
      if (typeof conn.isConnected === 'function') {
        return (await conn.isConnected()) ? 'up' : 'down';
      }
      return 'up';
    }
    if (typeof conn.execute === 'function') {
      await conn.execute('SELECT 1');
      return 'up';
    }
    if (typeof conn.isConnected === 'function') {
      return (await conn.isConnected()) ? 'up' : 'down';
    }
    return 'up';
  } catch {
    return 'down';
  }
}

@ApiTags('monitoring')
@Controller('monitoring')
export class MonitoringController {
  constructor(
    @Optional()
    @Inject(PG_POOLS)
    private readonly pools?: Record<string, PgPool | undefined>,
    @Optional() private readonly cache?: RedisCacheService,
    @Optional()
    @Inject(DB_ORMS)
    private readonly orms?: readonly OrmConnectionHandle[],
  ) {}

  @Get('health')
  @Public()
  health() {
    return {
      status: 'ok',
      workerId: process.pid,
      uptime: process.uptime(),
      memory: process.memoryUsage(),
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  @Public()
  async ready() {
    const dbChecks: Record<string, 'up' | 'down'> = {};
    let allDbUp = true;

    for (const [name, pool] of Object.entries(this.pools ?? {})) {
      if (!pool) continue;
      const state = await checkPgPool(pool);
      dbChecks[name] = state;
      if (state === 'down') allDbUp = false;
    }

    if (this.orms?.length) {
      for (let idx = 0; idx < this.orms.length; idx++) {
        const orm = this.orms[idx];
        const name = ORM_CONTEXT_NAMES[idx] ?? `orm_${idx}`;
        if (!orm || dbChecks[name]) continue;
        const state = await checkOrmHandle(orm);
        dbChecks[name] = state;
        if (state === 'down') allDbUp = false;
      }
    }

    const redis = this.cache ? await this.cache.ping() : 'disabled';
    if (!allDbUp || redis === 'down') {
      throw AppError.serviceUnavailable('SERVICE_UNAVAILABLE');
    }

    return {
      status: 'ready',
      databases: dbChecks,
      redis,
      timestamp: new Date().toISOString(),
    };
  }

  @Get('stats')
  @Authorize(Role.ADMIN)
  stats() {
    const memUsage = process.memoryUsage();
    const cpuUsage = process.cpuUsage();

    return {
      worker: {
        pid: process.pid,
        uptime: process.uptime(),
      },
      memory: {
        rss: memUsage.rss,
        heapTotal: memUsage.heapTotal,
        heapUsed: memUsage.heapUsed,
        external: memUsage.external,
        heapUsedPercent: (
          (memUsage.heapUsed / memUsage.heapTotal) *
          100
        ).toFixed(2),
      },
      cpu: {
        user: cpuUsage.user,
        system: cpuUsage.system,
      },
      system: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
      },
    };
  }
}

@Module({
  controllers: [MonitoringController],
})
export class MonitoringModule {}
