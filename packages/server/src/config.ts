import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:5432/cellgraph'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Max workbooks whose calculation engines are kept in memory (LRU). */
  CACHE_MAX_WORKBOOKS: z.coerce.number().int().min(1).default(100),
  /** Directory of the built web UI to serve; empty disables static serving. */
  WEB_DIST: z.string().optional(),
  INSTANCE_ID: z.string().optional(),
});

export type Config = z.output<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse(env);
}
