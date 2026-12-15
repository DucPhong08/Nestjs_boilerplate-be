process.env.NODE_ENV = 'test';
process.env.MODE = 'development';

process.env.DB_MAIN_DRIVER = 'postgresql';
process.env.DB_MAIN_URI = '';
process.env.DB_MAIN_HOST = '127.0.0.1';
process.env.DB_MAIN_PORT = '55432';
process.env.DB_MAIN_USERNAME = 'postgres';
process.env.DB_MAIN_PASSWORD = 'postgres';
process.env.DB_MAIN_DATABASE = 'hoc_tap_test';
process.env.DB_MAIN_SYNC_SCHEMA = 'true';
process.env.DB_MAIN_DEBUG = 'false';

process.env.DB_LOGS_DRIVER = 'postgresql';
process.env.DB_LOGS_URI = '';
process.env.DB_LOGS_HOST = '127.0.0.1';
process.env.DB_LOGS_PORT = '55432';
process.env.DB_LOGS_USERNAME = 'postgres';
process.env.DB_LOGS_PASSWORD = 'postgres';
process.env.DB_LOGS_DATABASE = 'hoc_tap_logs_test';
process.env.DB_LOGS_SYNC_SCHEMA = 'true';
process.env.DB_LOGS_DEBUG = 'false';

process.env.REDIS_HOST = '';
process.env.JWT_SECRET = 'p0-test-jwt-access-secret-key';
process.env.JWT_REFRESH_SECRET = 'p0-test-jwt-refresh-secret-key';
process.env.BCRYPT_ROUNDS = '4';

process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
process.env.GOOGLE_CALLBACK_URL = 'http://127.0.0.1:3000/auth/google/callback';

process.env.FACEBOOK_CLIENT_ID = 'test-facebook-client-id';
process.env.FACEBOOK_CLIENT_SECRET = 'test-facebook-client-secret';
process.env.FACEBOOK_CALLBACK_URL =
  'http://127.0.0.1:3000/auth/facebook/callback';
