import { Controller, Delete, ExecutionContext, Get } from '@nestjs/common';
import { DiscoveryModule, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Entity } from '@mikro-orm/core';
import { Role } from '@/common/constants/role.constant';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { Public } from '@/common/decorators/public.decorator';
import { BaseEntity } from '@/common/entity/base.entity';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import { BaseController } from '@/infra/controllers/base.controller';
import type { BaseControllerConfig } from '@/infra/controllers/base-controller.types';
import { RolesGuard } from '@/common/guards/roles.guard';
import { RoutePolicyScanner } from '@/common/guards/route-policy.scanner';

@Entity()
class DummyEntity extends BaseEntity {}

const DummyConfig: BaseControllerConfig<DummyEntity> = {
  entity: DummyEntity,
  access: {
    read: [Role.USER],
    write: [Role.ADMIN],
  },
};

function mockHttpContext(
  handler: (...args: unknown[]) => unknown,
  cls: new (...args: unknown[]) => unknown,
  user?: IAuthUser,
): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({
      getRequest: () => ({ user }),
    }),
  } as unknown as ExecutionContext;
}

describe('Phase 2 & 4 — RolesGuard, RoutePolicyScanner & BaseController Policy', () => {
  const normalUser: IAuthUser = {
    id: 'u-1',
    email: 'user@example.com',
    role: Role.USER,
    sessionId: 's-1',
  };
  const adminUser: IAuthUser = {
    id: 'a-1',
    email: 'admin@example.com',
    role: Role.ADMIN,
    sessionId: 's-2',
  };

  describe('RolesGuard (fail-closed + class-level default + handler override)', () => {
    const guard = new RolesGuard(new Reflector());

    class UnannotatedController {
      unannotatedRoute() {
        return 'nope';
      }
    }

    @Authorize(Role.ADMIN)
    class AdminClassController {
      inheritedAdminRoute() {
        return 'admin';
      }

      @Public()
      publicRoute() {
        return 'ok';
      }

      @Authorize(Role.USER)
      userOverrideRoute() {
        return 'user';
      }
    }

    const bare = new UnannotatedController();
    const scoped = new AdminClassController();

    it('chặn fail-closed (false) khi cả handler lẫn class đều thiếu decorator', () => {
      expect(
        guard.canActivate(
          mockHttpContext(
            bare.unannotatedRoute,
            UnannotatedController,
            adminUser,
          ),
        ),
      ).toBe(false);
    });

    it('cho qua route @Public() kể cả khi class gắn @Authorize(Role.ADMIN)', () => {
      expect(
        guard.canActivate(
          mockHttpContext(scoped.publicRoute, AdminClassController),
        ),
      ).toBe(true);
    });

    it('kế thừa @Authorize(Role.ADMIN) từ class và cho phép handler @Authorize(Role.USER) ghi đè chuẩn NestJS', () => {
      expect(
        guard.canActivate(
          mockHttpContext(
            scoped.inheritedAdminRoute,
            AdminClassController,
            normalUser,
          ),
        ),
      ).toBe(false);
      expect(
        guard.canActivate(
          mockHttpContext(
            scoped.inheritedAdminRoute,
            AdminClassController,
            adminUser,
          ),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          mockHttpContext(
            scoped.userOverrideRoute,
            AdminClassController,
            normalUser,
          ),
        ),
      ).toBe(true);
    });
  });

  describe('RoutePolicyScanner (poka-yoke lúc bootstrap)', () => {
    it('từ chối khởi động app nếu controller thường có route quên gắn @Public()/@Authorize()', async () => {
      @Controller('bad-standalone')
      class BadStandaloneController {
        @Get('ok')
        @Public()
        ok() {
          return 'ok';
        }

        @Delete('forgotten')
        forgotten() {
          return 'oops';
        }
      }

      const mod = await Test.createTestingModule({
        imports: [DiscoveryModule],
        controllers: [BadStandaloneController],
        providers: [RoutePolicyScanner],
      }).compile();
      const app = mod.createNestApplication({ logger: false });

      await expect(app.init()).rejects.toThrow(
        /BadStandaloneController\.forgotten/,
      );
    });

    it('từ chối khởi động app nếu subclass của BaseController thêm custom route quên gắn policy (sửa triệt để E3a)', async () => {
      @Controller('bad-subclass')
      class BadSubclassController extends BaseController(DummyConfig) {
        constructor() {
          super(undefined as never);
        }

        @Delete('custom-danger')
        customDanger() {
          return 'leaked';
        }
      }

      const mod = await Test.createTestingModule({
        imports: [DiscoveryModule],
        controllers: [BadSubclassController],
        providers: [RoutePolicyScanner],
      }).compile();
      const app = mod.createNestApplication({ logger: false });

      await expect(app.init()).rejects.toThrow(
        /BadSubclassController\.customDanger/,
      );
    });

    it('khởi động thành công khi mọi route (BaseController + custom) đều gắn policy tường minh; bỏ qua hàm helper thường', async () => {
      @Controller('good-subclass')
      class GoodSubclassController extends BaseController(DummyConfig) {
        constructor() {
          super(undefined as never);
        }

        @Delete('custom-safe')
        @Authorize(Role.ADMIN)
        customSafe() {
          return this.internalHelper();
        }

        private internalHelper() {
          return 'safe';
        }
      }

      const mod = await Test.createTestingModule({
        imports: [DiscoveryModule],
        controllers: [GoodSubclassController],
        providers: [RoutePolicyScanner],
      }).compile();
      const app = mod.createNestApplication({ logger: false });

      await expect(app.init()).resolves.toBeDefined();
      await app.close();
    });
  });
});
