import { Controller, Get, Inject, Optional } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { MikroORM } from '@mikro-orm/core';
import { Role } from '@/common/constants/role.constant';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { Public } from '@/common/decorators/public.decorator';
import { AppError } from '@/common/errors/app.error';
import { DB_ORMS } from '@/database/database.constants';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';

@ApiTags('monitoring')
@Controller('monitoring')
export class MonitoringController {
  constructor(
    @Optional() @Inject(DB_ORMS) private readonly orms?: MikroORM[],
    @Optional() private readonly cache?: RedisCacheService,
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

    for (const orm of this.orms ?? []) {
      const name = orm.config.get('contextName') ?? 'default';
      try {
        const connected = await orm.isConnected();
        if (!connected) {
          dbChecks[name] = 'down';
          allDbUp = false;
          continue;
        }
        const conn = orm.em.getConnection() as unknown as {
          execute?: (sql: string) => Promise<unknown>;
          getDb?: () => { command: (cmd: object) => Promise<unknown> };
        };
        const isMongo = orm.config
          .getDriver()
          .constructor.name.includes('Mongo');
        if (isMongo && typeof conn.getDb === 'function') {
          await conn.getDb().command({ ping: 1 });
        } else if (typeof conn.execute === 'function') {
          await conn.execute('SELECT 1');
        }
        dbChecks[name] = 'up';
      } catch {
        dbChecks[name] = 'down';
        allDbUp = false;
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
