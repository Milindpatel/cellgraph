import type { WebSocket } from 'ws';
import type { BatchListener } from './workbook-service.js';

/** Fans committed batches out to WebSocket subscribers of each workbook. */
export class LiveHub {
  private readonly subs = new Map<string, Set<WebSocket>>();

  subscribe(workbookId: string, socket: WebSocket): () => void {
    let set = this.subs.get(workbookId);
    if (!set) this.subs.set(workbookId, (set = new Set()));
    set.add(socket);
    return () => {
      set.delete(socket);
      if (set.size === 0) this.subs.delete(workbookId);
    };
  }

  subscriberCount(workbookId: string): number {
    return this.subs.get(workbookId)?.size ?? 0;
  }

  readonly onBatch: BatchListener = (b) => {
    const set = this.subs.get(b.workbookId);
    if (!set) return;
    const msg = JSON.stringify('reload' in b ? { type: 'reload', revision: b.revision } : { type: 'batch', ...b });
    for (const s of set) if (s.readyState === s.OPEN) s.send(msg);
  };

  closeAll(): void {
    for (const set of this.subs.values()) for (const s of set) s.close(1001, 'server shutting down');
    this.subs.clear();
  }
}
