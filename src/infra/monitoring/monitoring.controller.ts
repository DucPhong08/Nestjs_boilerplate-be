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

interface OrmConnHandle {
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
    private readonly orms?: readonly OrmConnHandle[],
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
      let state: 'up' | 'down' = 'up';
      try {
        await pool.query('SELECT 1');
      } catch {
        state = 'down';
      }
      dbChecks[name] = state;
      if (state === 'down') allDbUp = false;
    }

    for (const [idx, orm] of (this.orms ?? []).entries()) {
      const name = ORM_CONTEXT_NAMES[idx] ?? `orm_${idx}`;
      if (!orm || dbChecks[name]) continue;
      let state: 'up' | 'down' = 'up';
      try {
        const conn = orm.em.getConnection();
        const isMongo = Boolean(
          orm.em.getPlatform?.()?.usesDifferentSerializedPrimaryKey?.() ||
          typeof conn.getDb === 'function',
        );
        if (isMongo && typeof conn.isConnected === 'function') {
          state = (await conn.isConnected()) ? 'up' : 'down';
        } else if (!isMongo && typeof conn.execute === 'function') {
          await conn.execute('SELECT 1');
        } else if (!isMongo && typeof conn.isConnected === 'function') {
          state = (await conn.isConnected()) ? 'up' : 'down';
        }
      } catch {
        state = 'down';
      }
      dbChecks[name] = state;
      if (state === 'down') allDbUp = false;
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
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();

    return {
      worker: {
        pid: process.pid,
        uptime: process.uptime(),
      },
      memory: {
        rss: mem.rss,
        heapTotal: mem.heapTotal,
        heapUsed: mem.heapUsed,
        external: mem.external,
        heapUsedPercent: ((mem.heapUsed / mem.heapTotal) * 100).toFixed(2),
      },
      cpu: {
        user: cpu.user,
        system: cpu.system,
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
