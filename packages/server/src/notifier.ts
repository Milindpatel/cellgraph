import pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { NOTIFY_CHANNEL, type WorkbookService } from './workbook-service.js';

/**
 * Listens for batches committed by any instance (including this one) and lets the service
 * catch its cached engines up. Reconnects with capped exponential backoff.
 */
export class OpNotifier {
  private client: pg.Client | null = null;
  private stopped = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly connectionString: string,
    private readonly service: WorkbookService,
    private readonly log: FastifyBaseLogger,
  ) {}

  async start(): Promise<void> {
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on('notification', (msg) => {
      if (msg.channel !== NOTIFY_CHANNEL || !msg.payload) return;
      try {
        const { workbookId } = JSON.parse(msg.payload) as { workbookId: string };
        this.service
          .catchUp(workbookId)
          .catch((e: unknown) => this.log.warn({ err: e, workbookId }, 'catch-up failed'));
      } catch (e) {
        this.log.warn({ err: e }, 'bad notification payload');
      }
    });
    client.on('error', (err) => {
      this.log.warn({ err }, 'notifier connection lost');
      this.scheduleReconnect();
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
      this.client = client;
      this.attempt = 0;
    } catch (err) {
      this.log.warn({ err }, 'notifier failed to connect');
      await client.end().catch(() => undefined);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) return;
    const old = this.client;
    this.client = null;
    old?.end().catch(() => undefined);
    const delay = Math.min(30_000, 250 * 2 ** this.attempt++);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.client?.end().catch(() => undefined);
    this.client = null;
  }
}
