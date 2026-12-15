import { Module } from '@nestjs/common';
import { RepositoryProvider } from '@/infra/repositories/common/repository';
import { SettingController } from './controllers/setting.controller';
import { Setting } from './entities/setting.entity';
import { SettingMikroRepository } from './repositories/setting-mikro.repository';
import { SettingService } from './services/setting.service';

@Module({
  controllers: [SettingController],
  providers: [
    RepositoryProvider(Setting, SettingMikroRepository),
    SettingService,
  ],
  exports: [SettingService],
})
export class SettingsModule {}
