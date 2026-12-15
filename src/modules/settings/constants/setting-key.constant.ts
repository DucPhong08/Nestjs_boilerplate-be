import { GeneralInfo } from '../entities/value-objects/general-info';
import { MaintenanceSettings } from '../entities/value-objects/maintenance-settings';

export const SETTING_SCHEMA = {
  MAINTENANCE_SETTINGS: MaintenanceSettings,
  GENERAL_INFO: GeneralInfo,
} as const;

export type SettingKey = keyof typeof SETTING_SCHEMA;

export type SettingValue<K extends SettingKey = SettingKey> = InstanceType<
  (typeof SETTING_SCHEMA)[K]
>;

export const SettingKey = Object.freeze(
  Object.fromEntries(Object.keys(SETTING_SCHEMA).map((key) => [key, key])) as {
    readonly [K in SettingKey]: K;
  },
);
