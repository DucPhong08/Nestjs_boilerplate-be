import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import type { RequestMeta } from '../auth.types';
import type { SessionEntity } from '../entities/session.entity';

export interface SessionRepository extends BaseRepository<SessionEntity> {
  rotateToken(params: {
    sessionId: string;
    currentHash: string;
    nextHash: string;
    expiresAt: Date;
    meta?: RequestMeta;
    fallbackIp?: string;
    fallbackUa?: string;
  }): Promise<boolean>;
  revokeById(sessionId: string): Promise<boolean>;
  revokeAllByUser(userId: string, exceptSessionId?: string): Promise<number>;
}
