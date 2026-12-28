import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { parseA1 } from '@cellgraph/engine';
import Fastify, { type FastifyInstance } from 'fastify';
import { z, ZodError } from 'zod';
import type { Pool } from './db.js';
import { ApiError } from './errors.js';
import { LiveHub } from './live.js';
import { OpNotifier } from './notifier.js';
import { opBatchSchema } from './ops.js';
import { WorkbookService } from './workbook-service.js';

export interface AppOptions {
  pool: Pool;
  databaseUrl: string;
  logLevel?: string;
  cacheMax?: number;
  webDist?: string | undefined;
  /** Disable LISTEN/NOTIFY (single-instance tests). */
  listen?: boolean;
}

const createWorkbookSchema = z.object({
  name: z.string().trim().min(1).max(200),
  sheets: z.array(z.string()).min(1).max(50).default(['Sheet1']),
});

const idParams = z.object({ id: z.string() });
const sheetParams = z.object({ id: z.string(), sheet: z.string().min(1).max(64) });
const cellParams = sheetParams.extend({ a1: z.string().max(12) });
const opsQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: opts.logLevel ?? 'info' },
    bodyLimit: 2 * 1024 * 1024,
  });
  const service = new WorkbookService(opts.pool, { cacheMax: opts.cacheMax ?? 100 });
  const hub = new LiveHub();
  service.onBatch(hub.onBatch);
  const notifier = opts.listen === false ? null : new OpNotifier(opts.databaseUrl, service, app.log);

  app.decorate('workbooks', service);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'validation_error', message: 'invalid request', issues: err.issues });
    }
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal_error', message: 'internal server error' });
  });

  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });

  app.get('/healthz', async () => {
    await opts.pool.query('SELECT 1');
    return { ok: true };
  });

  app.get('/api/workbooks', async () => ({ workbooks: await service.list() }));

  app.post('/api/workbooks', async (req, reply) => {
    const body = createWorkbookSchema.parse(req.body);
    const wb = await service.create(body.name, body.sheets);
    return reply.status(201).send(wb);
  });

  app.get('/api/workbooks/:id', async (req) => {
    const { id } = idParams.parse(req.params);
    return service.snapshot(id);
  });

  app.post('/api/workbooks/:id/ops', async (req) => {
    const { id } = idParams.parse(req.params);
    const batch = opBatchSchema.parse(req.body);
    return service.applyOps(id, batch);
  });

  app.get('/api/workbooks/:id/ops', async (req) => {
    const { id } = idParams.parse(req.params);
    const q = opsQuery.parse(req.query);
    return { ops: await service.opsSince(id, q.after, q.limit) };
  });

  app.get('/api/workbooks/:id/sheets/:sheet/cells/:a1/trace', async (req) => {
    const p = cellParams.parse(req.params);
    const a = parseA1(p.a1);
    if (!a) throw new ApiError(400, 'bad_cell', `invalid cell reference '${p.a1}'`);
    return service.trace(p.id, p.sheet, a.row, a.col);
  });

  app.get('/api/workbooks/:id/sheets/:sheet/export.csv', async (req, reply) => {
    const p = sheetParams.parse(req.params);
    const csv = await service.exportCsv(p.id, p.sheet);
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${p.sheet.replace(/[^A-Za-z0-9_-]/g, '_')}.csv"`)
      .send(csv);
  });

  app.get('/api/workbooks/:id/live', { websocket: true }, (socket, req) => {
    const { id } = idParams.parse(req.params);
    // Subscribe before reading the revision so no batch can slip between them.
    const unsubscribe = hub.subscribe(id, socket);
    socket.on('close', unsubscribe);
    socket.on('message', (data) => {
      if (data.toString() === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
    });
    service
      .snapshot(id)
      .then((snap) => socket.send(JSON.stringify({ type: 'hello', revision: snap.revision })))
      .catch(() => socket.close(4404, 'workbook not found'));
  });

  const webDist = opts.webDist ? resolve(opts.webDist) : undefined;
  if (webDist && existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.status(404).send({ error: 'not_found', message: 'route not found' });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'not_found', message: 'route not found' }));
  }

  app.addHook('onReady', async () => {
    await notifier?.start();
  });
  app.addHook('onClose', async () => {
    hub.closeAll();
    await notifier?.stop();
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    workbooks: WorkbookService;
  }
}
