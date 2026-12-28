import type { Batch, Snapshot } from './state';

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new ApiFailure(res.status, body.error ?? 'error', body.message ?? res.statusText);
  }
  return (await res.json()) as T;
}

export type Op =
  | { type: 'set'; sheet: string; row: number; col: number; raw: string }
  | { type: 'insertRows' | 'deleteRows' | 'insertCols' | 'deleteCols'; sheet: string; at: number; count: number }
  | { type: 'addSheet'; name: string };

export const api = {
  list: () =>
    call<{ workbooks: { id: string; name: string; revision: number; updatedAt: string }[] }>('/api/workbooks'),
  create: (name: string) => call<Snapshot>('/api/workbooks', { method: 'POST', body: JSON.stringify({ name }) }),
  snapshot: (id: string) => call<Snapshot>(`/api/workbooks/${id}`),
  ops: (id: string, baseRevision: number, clientId: string, ops: Op[]) =>
    call<Batch>(`/api/workbooks/${id}/ops`, { method: 'POST', body: JSON.stringify({ baseRevision, clientId, ops }) }),
  trace: (id: string, sheet: string, a1: string) =>
    call<{ precedents: string[]; dependents: string[] }>(
      `/api/workbooks/${id}/sheets/${encodeURIComponent(sheet)}/cells/${a1}/trace`,
    ),
};

export function liveUrl(id: string): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/api/workbooks/${id}/live`;
}
