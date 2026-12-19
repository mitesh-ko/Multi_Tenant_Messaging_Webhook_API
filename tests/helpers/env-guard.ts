import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

const ALLOWED_TEST_ENVS = new Set(['development', 'test']);

export interface EnvGuardOptions {
  rootDir?: string;
  processEnv?: NodeJS.ProcessEnv;
}

/**
 * Prevents Vitest from running tests when either `process.env.NODE_ENV` or `.env`'s
 * `NODE_ENV` is set to a non-development/non-test environment (e.g., `production`).
 */
export function assertSafeTestEnvironment(options: EnvGuardOptions = {}): void {
  const rootDir = options.rootDir ?? process.cwd();
  const processEnv = options.processEnv ?? process.env;

  const runtimeNodeEnv = processEnv.NODE_ENV?.trim();
  if (runtimeNodeEnv && !ALLOWED_TEST_ENVS.has(runtimeNodeEnv)) {
    throw new Error(
      `Refusing to run tests: process.env.NODE_ENV is "${runtimeNodeEnv}". Tests are only allowed when NODE_ENV is "development" or "test".`
    );
  }

  const envFilePath = path.resolve(rootDir, '.env');
  if (fs.existsSync(envFilePath)) {
    const parsedEnv = dotenv.parse(fs.readFileSync(envFilePath, 'utf8'));
    const dotEnvNodeEnv = parsedEnv.NODE_ENV?.trim();
    if (dotEnvNodeEnv && !ALLOWED_TEST_ENVS.has(dotEnvNodeEnv)) {
      throw new Error(
        `Refusing to run tests: .env sets NODE_ENV="${dotEnvNodeEnv}". Tests are only allowed when NODE_ENV is "development" or "test".`
      );
    }
  }
}

export default function setup(): void {
  assertSafeTestEnvironment();
}
