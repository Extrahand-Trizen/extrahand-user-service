import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://production-placeholder/extrahand';
process.env.MONGODB_DB = 'production-database-placeholder';
process.env.TEST_MONGODB_URI = 'mongodb://isolated-test-placeholder/return-tests';
process.env.TEST_MONGODB_DB = 'isolated-return-test';
process.env.TEST_DATABASE_CONFIRMATION = 'I_CONFIRM_ISOLATED_TEST_DATABASE';
process.env.ACCESS_TOKEN_SECRET = 'test-access-token-secret-placeholder-000000000000';
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-token-secret-placeholder-000000000000';

async function run(): Promise<void> {
  const { config, selectDatabaseConfig } = await import('../config/env');
  assert.equal(config.MONGODB_URI, process.env.TEST_MONGODB_URI);
  assert.equal(config.MONGODB_DB, process.env.TEST_MONGODB_DB);

  const testSettings = {
    NODE_ENV: 'test' as const,
    MONGODB_URI: 'mongodb://production-placeholder/extrahand',
    MONGODB_DB: 'production-database-placeholder',
    TEST_MONGODB_URI: 'mongodb://isolated-test-placeholder/return-tests',
    TEST_MONGODB_DB: 'isolated-return-test',
    TEST_DATABASE_CONFIRMATION: 'I_CONFIRM_ISOLATED_TEST_DATABASE',
  };

  assert.deepEqual(selectDatabaseConfig(testSettings), {
    MONGODB_URI: testSettings.TEST_MONGODB_URI,
    MONGODB_DB: testSettings.TEST_MONGODB_DB,
  });
  assert.throws(
    () => selectDatabaseConfig({ ...testSettings, TEST_MONGODB_URI: undefined }),
    /TEST_MONGODB_URI and TEST_MONGODB_DB are required/,
  );
  assert.throws(
    () => selectDatabaseConfig({ ...testSettings, TEST_DATABASE_CONFIRMATION: undefined }),
    /TEST_DATABASE_CONFIRMATION must confirm/,
  );
  assert.throws(
    () => selectDatabaseConfig({ ...testSettings, TEST_MONGODB_URI: testSettings.MONGODB_URI }),
    /Test and regular MongoDB URIs must be different/,
  );

  const developmentSettings = {
    ...testSettings,
    NODE_ENV: 'development' as const,
    MONGODB_URI: 'mongodb://configured-development-placeholder/extrahand',
  };
  assert.deepEqual(selectDatabaseConfig(developmentSettings), {
    MONGODB_URI: developmentSettings.MONGODB_URI,
    MONGODB_DB: developmentSettings.MONGODB_DB,
  });

  console.log('User Service database environment safety tests passed.');
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Database environment safety test failed.');
  process.exitCode = 1;
});
