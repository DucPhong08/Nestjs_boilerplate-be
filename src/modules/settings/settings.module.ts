import { Module } from '@nestjs/common';
import {
  RepositoryProvider,
  repoToken,
} from '@/infra/repositories/common/repository';
import { SettingController } from './controllers/setting.controller';
import { Setting } from './entities/setting.entity';
import { SettingService } from './services/setting.service';

@Module({
  controllers: [SettingController],
  providers: [...RepositoryProvider(Setting), SettingService],
  exports: [repoToken(Setting), SettingService],
})
export class SettingsModule {}
