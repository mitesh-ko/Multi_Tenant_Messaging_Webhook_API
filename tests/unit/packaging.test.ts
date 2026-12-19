import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT_DIR = process.cwd();

function readRepoFile(relativePath: string): string {
  const fullPath = path.resolve(ROOT_DIR, relativePath);
  expect(fs.existsSync(fullPath), `Expected ${relativePath} to exist`).toBe(true);
  return fs.readFileSync(fullPath, 'utf8');
}

interface PostmanVariable {
  key: string;
  value: string;
  type?: string;
}

interface PostmanHeader {
  key: string;
  value: string;
}

interface PostmanRequest {
  method?: string;
  header?: PostmanHeader[];
  body?: {
    mode?: string;
    raw?: string;
  };
  url?: {
    raw?: string;
    path?: string[];
  };
}

interface PostmanEvent {
  listen?: string;
  script?: {
    exec?: string[];
  };
}

interface PostmanItem {
  name: string;
  item?: PostmanItem[];
  request?: PostmanRequest;
  event?: PostmanEvent[];
  description?: string;
}

interface PostmanCollection {
  info?: {
    name?: string;
    schema?: string;
  };
  variable?: PostmanVariable[];
  item?: PostmanItem[];
}

function flattenPostmanRequests(items: PostmanItem[]): PostmanItem[] {
  const leaves: PostmanItem[] = [];
  for (const item of items) {
    if (Array.isArray(item.item)) {
      leaves.push(...flattenPostmanRequests(item.item));
    } else if (item.request) {
      leaves.push(item);
    }
  }
  return leaves;
}

describe('Packaging & Documentation Contracts (Unit Tests)', () => {
  describe('openapi.yaml completeness', () => {
    const spec = readRepoFile('openapi.yaml');

    it('declares OpenAPI 3.0.0 and documents all 9 implemented paths', () => {
      expect(spec).toMatch(/^openapi:\s*3\.0\.0/m);

      const expectedPaths = [
        '/api/v1/messages',
        '/api/v1/messages/{messageId}',
        '/api/v1/conversations/{conversationId}/messages',
        '/api/v1/webhooks/provider',
        '/health',
        '/healthz',
        '/livez',
        '/readyz',
        '/metrics',
      ];

      for (const routePath of expectedPaths) {
        expect(spec, `Missing path ${routePath} in openapi.yaml`).toContain(`  ${routePath}:`);
      }
    });

    it('documents required security headers, rate-limit headers, and conflict error code', () => {
      const requiredTokens = [
        'x-tenant-id',
        'x-webhook-secret',
        'X-RateLimit-Limit',
        'Retry-After',
        'WEBHOOK_PAYLOAD_CONFLICT',
      ];

      for (const token of requiredTokens) {
        expect(spec, `Missing ${token} in openapi.yaml`).toContain(token);
      }
    });
  });

  describe('postman_collection.json validity', () => {
    const rawJson = readRepoFile('postman_collection.json');
    const collection = JSON.parse(rawJson) as PostmanCollection;

    it('is valid Postman v2.1.0 JSON with required collection variables', () => {
      expect(collection.info?.schema).toBe(
        'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
      );

      const variableKeys = new Set((collection.variable ?? []).map((v) => v.key));
      for (const requiredVar of ['baseUrl', 'tenantId', 'conversationId', 'messageId']) {
        expect(variableKeys.has(requiredVar), `Missing variable ${requiredVar}`).toBe(true);
      }
    });

    it('includes requests covering all core message, pagination, isolation, and webhook scenarios', () => {
      const requests = flattenPostmanRequests(collection.item ?? []);
      expect(requests.length).toBeGreaterThanOrEqual(9);

      const findRequest = (predicate: (item: PostmanItem) => boolean): PostmanItem | undefined =>
        requests.find(predicate);

      // Message creation
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'POST' &&
            r.request?.url?.raw?.includes('/api/v1/messages') === true
        )
      ).toBeDefined();

      // Message lookup
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'GET' &&
            r.request?.url?.raw?.includes('/api/v1/messages/{{messageId}}') === true &&
            r.request?.header?.some((h) => h.key === 'x-tenant-id' && h.value === '{{tenantId}}') ===
              true
        )
      ).toBeDefined();

      // Cross-tenant read (404)
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'GET' &&
            r.request?.url?.raw?.includes('/api/v1/messages/{{messageId}}') === true &&
            r.request?.header?.some(
              (h) => h.key === 'x-tenant-id' && h.value === '{{otherTenantId}}'
            ) === true
        )
      ).toBeDefined();

      // Conversation pagination (initial + cursor next page)
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'GET' &&
            r.request?.url?.raw?.includes('/api/v1/conversations/{{conversationId}}/messages') ===
              true &&
            r.request?.url?.raw?.includes('cursor=') === true
        )
      ).toBeDefined();

      // Duplicate webhook (200)
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'POST' &&
            r.request?.url?.raw?.includes('/api/v1/webhooks/provider') === true &&
            r.name.toLowerCase().includes('duplicate')
        )
      ).toBeDefined();

      // Conflict webhook (409 / WEBHOOK_PAYLOAD_CONFLICT)
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'POST' &&
            r.request?.url?.raw?.includes('/api/v1/webhooks/provider') === true &&
            (r.event ?? []).some((e) =>
              (e.script?.exec ?? []).some((line) => line.includes('WEBHOOK_PAYLOAD_CONFLICT'))
            )
        )
      ).toBeDefined();

      // Out-of-order webhook (late SENT)
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'POST' &&
            r.request?.url?.raw?.includes('/api/v1/webhooks/provider') === true &&
            r.name.toLowerCase().includes('out-of-order') &&
            r.request?.body?.raw?.includes('"SENT"') === true
        )
      ).toBeDefined();

      // Unknown message webhook (404)
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'POST' &&
            r.request?.url?.raw?.includes('/api/v1/webhooks/provider') === true &&
            r.name.toLowerCase().includes('unknown')
        )
      ).toBeDefined();

      // FAILED webhook
      expect(
        findRequest(
          (r) =>
            r.request?.method === 'POST' &&
            r.request?.url?.raw?.includes('/api/v1/webhooks/provider') === true &&
            r.request?.body?.raw?.includes('"FAILED"') === true
        )
      ).toBeDefined();
    });
  });

  describe('.env.example safety', () => {
    const envExample = readRepoFile('.env.example');

    it('contains placeholder database password and empty secret/Redis passwords', () => {
      const envEntries = new Map<string, string>();
      for (const rawLine of envExample.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) {
          continue;
        }
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) {
          continue;
        }
        envEntries.set(line.slice(0, eqIdx), line.slice(eqIdx + 1));
      }

      expect(envEntries.get('POSTGRES_PASSWORD')).toBe('your_postgres_password_placeholder');
      expect(envEntries.get('WEBHOOK_SECRET')).toBe('');
      expect(envEntries.get('REDIS_PASSWORD')).toBe('');
      expect(envExample).not.toMatch(/postgres:\/\/[^:]+:(?!your_postgres_password_placeholder)[^@]+@/);
    });
  });

  describe('docs/DESIGN.md & README.md completeness', () => {
    const designDoc = readRepoFile('docs/DESIGN.md');
    const readme = readRepoFile('README.md');

    it('docs/DESIGN.md contains all required architectural sections', () => {
      const requiredHeadings = [
        /^##\s+1\.\s+Idempotency/m,
        /^##\s+2\.\s+Status Transitions/m,
        /^##\s+3\.\s+Tenant Isolation/m,
        /^##\s+4\.\s+Durability/m,
        /^##\s+5\.\s+Concurrency/m,
        /^##\s+6\.\s+Production & Scale/m,
      ];

      for (const pattern of requiredHeadings) {
        expect(designDoc, `Missing section ${pattern} in docs/DESIGN.md`).toMatch(pattern);
      }
    });

    it('README.md documents exact install, compose, migrate, and test commands and links artifacts', () => {
      const requiredCommands = [
        'npm install',
        'cp .env.example .env',
        'docker compose up -d --build',
        'npm run migrate',
        'npm test',
      ];

      for (const cmd of requiredCommands) {
        expect(readme, `Missing command "${cmd}" in README.md`).toContain(cmd);
      }

      expect(readme).toContain('docs/DESIGN.md');
      expect(readme).toContain('openapi.yaml');
      expect(readme).toContain('postman_collection.json');
    });
  });
});
