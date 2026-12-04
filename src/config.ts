/**
 * Settings from environment variables (see .env.example). Fails fast on anything missing.
 * The Teams SDK reads CLIENT_ID, CLIENT_SECRET and TENANT_ID itself.
 */
import type { LoginFormat } from './conversation.js';
import type { GlpiConfig } from './glpi/client.js';

export interface Config {
  port: number;
  dbPath: string;
  loginFormat: LoginFormat;
  webhookSecret: string;
  glpi: GlpiConfig;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim() ?? '';
  if (value === '') {
    throw new Error(`Missing setting ${name} (see .env.example)`);
  }
  return value;
}

function optionalInt(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const value = env[name]?.trim() ?? '';
  if (value === '') {
    return undefined;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${name} must be a whole number`);
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  for (const name of ['CLIENT_ID', 'CLIENT_SECRET', 'TENANT_ID']) {
    required(env, name);
  }

  const baseUrl = required(env, 'GLPI_URL').replace(/\/+$/, '');
  if (!/^https:\/\//i.test(baseUrl) && env.GLPI_ALLOW_HTTP !== '1') {
    throw new Error('GLPI_URL must use https:// (set GLPI_ALLOW_HTTP=1 only for a test server on the same host)');
  }

  const webhookSecret = required(env, 'GLPI_WEBHOOK_SECRET');
  if (webhookSecret.length < 32) {
    throw new Error('GLPI_WEBHOOK_SECRET must be at least 32 characters');
  }

  const loginFormat = (env.LOGIN_FORMAT?.trim() || 'upn') as LoginFormat;
  if (loginFormat !== 'upn' && loginFormat !== 'upn_local') {
    throw new Error('LOGIN_FORMAT must be "upn" or "upn_local" (match the entrasync setting)');
  }

  return {
    port: optionalInt(env, 'PORT') ?? 3978,
    dbPath: env.DB_PATH?.trim() || '/data/teams-bot.sqlite',
    loginFormat,
    webhookSecret,
    glpi: {
      baseUrl,
      clientId: required(env, 'GLPI_CLIENT_ID'),
      clientSecret: required(env, 'GLPI_CLIENT_SECRET'),
      username: required(env, 'GLPI_USERNAME'),
      password: required(env, 'GLPI_PASSWORD'),
      entityId: optionalInt(env, 'GLPI_ENTITY_ID'),
      requestTypeId: optionalInt(env, 'GLPI_REQUEST_TYPE_ID'),
    },
  };
}
