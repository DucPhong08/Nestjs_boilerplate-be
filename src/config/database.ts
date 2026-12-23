import { bool, ensureEnvLoaded, isProd, num, required, str } from './env';

export const DB_CONTEXTS = {
  MAIN: 'main',
  LOGS: 'logs',
} as const;

export type DbContext = (typeof DB_CONTEXTS)[keyof typeof DB_CONTEXTS];
export const DB_CONTEXT_NAMES: DbContext[] = Object.values(DB_CONTEXTS);

export const REPO_DRIVERS = {
  RAW: 'raw',
  ORM: 'orm',
} as const;

export type RepoDriver = (typeof REPO_DRIVERS)[keyof typeof REPO_DRIVERS];

const VALID_DRIVERS = new Set<string>(Object.values(REPO_DRIVERS));

const DEFAULT_DB_HOST = 'localhost';
const DEFAULT_DB_PORT = 5432;
const DEFAULT_POOL_MIN = 1;
const DEFAULT_POOL_MAX = 10;
// PostgreSQL đọc '+07:00' theo kiểu POSIX, tức UTC-7, nên phải dùng tên vùng
const DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
const SAFE_OPTION_RE = /^[a-zA-Z0-9_+\-:/.,]+$/;

export interface DbConnectionConfig {
  driver: 'postgres' | 'mongo';
  isMongo: boolean;
  uri?: string;
  host: string;
  port: number;
  user?: string;
  password?: string;
  database?: string;
  poolMin: number;
  poolMax: number;
  timezone: string;
  schema?: string;
  ssl?: boolean | { rejectUnauthorized: false };
}

export function getRepoDriver(override?: RepoDriver): RepoDriver {
  ensureEnvLoaded();
  const rawEnv = str('DB_REPO_DRIVER')?.toLowerCase();
  if (rawEnv !== undefined && !VALID_DRIVERS.has(rawEnv)) {
    throw new Error(
      `Biến môi trường DB_REPO_DRIVER không hợp lệ: "${rawEnv}". Chỉ chấp nhận "raw" hoặc "orm".`,
    );
  }
  if (override !== undefined && !VALID_DRIVERS.has(override)) {
    throw new Error(
      `RepoDriver không hợp lệ: "${String(override)}". Chỉ chấp nhận "raw" hoặc "orm".`,
    );
  }
  return override ?? (rawEnv as RepoDriver | undefined) ?? REPO_DRIVERS.RAW;
}

export function isOrmEnabled(): boolean {
  return bool('DB_ORM_ENABLED') ?? getRepoDriver() === REPO_DRIVERS.ORM;
}

export function isMongoContext(context: string = DB_CONTEXTS.MAIN): boolean {
  ensureEnvLoaded();
  const prefix = `DB_${context.toUpperCase()}_`;
  const driver = str(`${prefix}DRIVER`)?.toLowerCase();
  const uri = str(`${prefix}URI`)?.trim().toLowerCase();
  return (
    driver === 'mongo' ||
    driver === 'mongodb' ||
    Boolean(uri?.startsWith('mongodb'))
  );
}

export function hasMongoContext(): boolean {
  return DB_CONTEXT_NAMES.some(isMongoContext);
}

export function dbConfig(
  context: DbContext | (string & {}) = DB_CONTEXTS.MAIN,
): DbConnectionConfig {
  ensureEnvLoaded();
  const prefix = `DB_${context.toUpperCase()}_`;
  const rawUri = str(`${prefix}URI`);
  const isMongo = isMongoContext(context);

  const poolMin = num(`${prefix}POOL_MIN`) ?? DEFAULT_POOL_MIN;
  const poolMax = num(`${prefix}POOL_MAX`) ?? DEFAULT_POOL_MAX;
  if (!Number.isInteger(poolMin) || poolMin < 0) {
    throw new Error(
      `Context "${context}": POOL_MIN (${poolMin}) phải là số nguyên >= 0.`,
    );
  }
  if (!Number.isInteger(poolMax) || poolMax < 1) {
    throw new Error(
      `Context "${context}": POOL_MAX (${poolMax}) phải là số nguyên >= 1.`,
    );
  }
  if (poolMin > poolMax) {
    throw new Error(
      `Context "${context}": POOL_MIN (${poolMin}) > POOL_MAX (${poolMax}).`,
    );
  }

  const timezone = str(`${prefix}TIMEZONE`) ?? DEFAULT_TIMEZONE;
  if (!SAFE_OPTION_RE.test(timezone)) {
    throw new Error(`Giá trị ${prefix}TIMEZONE không hợp lệ: "${timezone}"`);
  }
  const schema = str(`${prefix}SCHEMA`);
  if (schema && !SAFE_OPTION_RE.test(schema)) {
    throw new Error(`Giá trị ${prefix}SCHEMA không hợp lệ: "${schema}"`);
  }

  const sslEnabled = bool(`${prefix}SSL`);
  const ssl: DbConnectionConfig['ssl'] =
    sslEnabled === undefined
      ? undefined
      : !sslEnabled
        ? false
        : bool(`${prefix}SSL_REJECT_UNAUTHORIZED`) === false
          ? { rejectUnauthorized: false }
          : true;

  const explicitDb = str(`${prefix}DATABASE`);
  const host = str(`${prefix}HOST`) ?? DEFAULT_DB_HOST;
  const port = num(`${prefix}PORT`) ?? DEFAULT_DB_PORT;
  const user = str(`${prefix}USERNAME`);
  const password = str(`${prefix}PASSWORD`);

  if (isMongo) {
    return {
      driver: 'mongo',
      isMongo: true,
      uri: isProd()
        ? required(`${prefix}URI`)
        : (rawUri ?? 'mongodb://localhost:27017/app'),
      host,
      port,
      user,
      password,
      database: explicitDb,
      poolMin,
      poolMax,
      timezone,
      schema,
      ssl,
    };
  }

  const database = rawUri
    ? explicitDb
    : isProd()
      ? required(`${prefix}DATABASE`)
      : (explicitDb ?? 'app');

  return {
    driver: 'postgres',
    isMongo: false,
    uri: rawUri,
    host,
    port,
    user,
    password,
    database,
    poolMin,
    poolMax,
    timezone,
    schema,
    ssl,
  };
}
