import { EngineError } from '@cellgraph/engine';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found`);

/** A concurrent structural edit made the incoming op impossible to rebase (e.g. its row was deleted). */
export class ConflictError extends ApiError {
  constructor(message: string) {
    super(409, 'conflict', message);
  }
}

export function fromEngineError(e: EngineError): ApiError {
  const status = e.code === 'duplicate_sheet' ? 409 : 422;
  return new ApiError(status, e.code, e.message);
}
