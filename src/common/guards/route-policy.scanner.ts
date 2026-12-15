import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { Role } from '@/common/constants/role.constant';
import { ROLES_KEY } from '../decorators/authorize.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

@Injectable()
export class RoutePolicyScanner implements OnApplicationBootstrap {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly metadataScanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onApplicationBootstrap(): void {
    const missing: string[] = [];

    for (const wrapper of this.discovery.getControllers()) {
      const instance: unknown = wrapper.instance;
      const metatype = wrapper.metatype;
      if (
        !instance ||
        typeof instance !== 'object' ||
        !metatype ||
        !Reflect.hasMetadata(PATH_METADATA, metatype)
      ) {
        continue;
      }

      const proto = Object.getPrototypeOf(instance) as object | null;
      if (!proto) continue;

      for (const method of this.metadataScanner.getAllMethodNames(proto)) {
        const handler = (instance as Record<string, unknown>)[method];
        if (
          typeof handler !== 'function' ||
          !Reflect.hasMetadata(METHOD_METADATA, handler)
        ) {
          continue;
        }

        const targets = [handler, metatype];
        const isPublic = this.reflector.getAllAndOverride<boolean>(
          IS_PUBLIC_KEY,
          targets,
        );
        const roles = this.reflector.getAllAndOverride<Role[]>(
          ROLES_KEY,
          targets,
        );
        if (!isPublic && !roles?.length) {
          missing.push(`${metatype.name}.${method}`);
        }
      }
    }

    if (missing.length > 0) {
      throw new Error(
        `Missing @Public() or @Authorize() policy on routes: ${missing.join(', ')}`,
      );
    }
  }
}
