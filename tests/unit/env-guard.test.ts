import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSafeTestEnvironment } from '../helpers/env-guard.js';

describe('Test Environment Guard (Unit Tests)', () => {
  const tempDirs: string[] = [];

  const createTempRoot = (dotEnvContent?: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-guard-test-'));
    tempDirs.push(dir);
    if (dotEnvContent !== undefined) {
      fs.writeFileSync(path.join(dir, '.env'), dotEnvContent, 'utf8');
    }
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('allows tests when .env is absent and NODE_ENV is test or development', () => {
    const dir = createTempRoot();
    expect(() => assertSafeTestEnvironment({ rootDir: dir, processEnv: { NODE_ENV: 'test' } })).not.toThrow();
    expect(() =>
      assertSafeTestEnvironment({ rootDir: dir, processEnv: { NODE_ENV: 'development' } })
    ).not.toThrow();
  });

  it('allows tests when .env sets NODE_ENV=development or NODE_ENV=test', () => {
    const devDir = createTempRoot('NODE_ENV=development\nWEBHOOK_SECRET=some-secret\n');
    expect(() =>
      assertSafeTestEnvironment({ rootDir: devDir, processEnv: { NODE_ENV: 'test' } })
    ).not.toThrow();

    const testDir = createTempRoot('NODE_ENV=test\n');
    expect(() =>
      assertSafeTestEnvironment({ rootDir: testDir, processEnv: { NODE_ENV: 'test' } })
    ).not.toThrow();
  });

  it('refuses to run tests when .env sets NODE_ENV=production or another non-dev value', () => {
    const prodDir = createTempRoot('NODE_ENV=production\n');
    expect(() =>
      assertSafeTestEnvironment({ rootDir: prodDir, processEnv: { NODE_ENV: 'test' } })
    ).toThrow(/Refusing to run tests: \.env sets NODE_ENV="production"/);

    const stagingDir = createTempRoot('NODE_ENV=staging\n');
    expect(() =>
      assertSafeTestEnvironment({ rootDir: stagingDir, processEnv: { NODE_ENV: 'test' } })
    ).toThrow(/Refusing to run tests: \.env sets NODE_ENV="staging"/);
  });

  it('refuses to run tests when process.env.NODE_ENV is production', () => {
    const dir = createTempRoot();
    expect(() =>
      assertSafeTestEnvironment({ rootDir: dir, processEnv: { NODE_ENV: 'production' } })
    ).toThrow(/Refusing to run tests: process\.env\.NODE_ENV is "production"/);
  });
});
