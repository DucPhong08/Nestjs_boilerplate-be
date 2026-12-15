import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { InjectOrm } from '@/infra/repositories/common/repository';
import { MikroOrmRepository } from '@/infra/repositories/mikro-orm/mikro-orm.repository';
import type { RequestMeta } from '../auth.types';
import { SessionEntity } from '../entities/session.entity';
import type { SessionRepository } from './session-repository.interface';

@Injectable()
export class SessionMikroRepository
  extends MikroOrmRepository<SessionEntity>
  implements SessionRepository
{
  constructor(@InjectOrm(SessionEntity) orm: MikroORM) {
    super(orm.em, SessionEntity, {
      populate: { getById: ['user'], getOne: ['user'] },
    });
  }

  async rotateToken(params: {
    sessionId: string;
    currentHash: string;
    nextHash: string;
    expiresAt: Date;
    meta?: RequestMeta;
    fallbackIp?: string;
    fallbackUa?: string;
  }): Promise<boolean> {
    const { count } = await this.updateMany(
      {
        id: params.sessionId,
        refreshTokenHash: params.currentHash,
        isRevoked: false,
        expiresAt: { $gt: new Date() },
      },
      {
        refreshTokenHash: params.nextHash,
        expiresAt: params.expiresAt,
        ipAddress: params.meta?.ipAddress ?? params.fallbackIp,
        userAgent: params.meta?.userAgent ?? params.fallbackUa,
      },
    );
    return count === 1;
  }

  async revokeById(sessionId: string): Promise<boolean> {
    const { count } = await this.updateMany(this.byId(sessionId), {
      isRevoked: true,
      revokedAt: new Date(),
    });
    return count > 0;
  }

  async revokeAllByUser(
    userId: string,
    exceptSessionId?: string,
  ): Promise<number> {
    const { count } = await this.updateMany(
      {
        user: userId,
        isRevoked: false,
        ...(exceptSessionId && { id: { $ne: exceptSessionId } }),
      },
      {
        isRevoked: true,
        revokedAt: new Date(),
      },
    );
    return count;
  }
}
