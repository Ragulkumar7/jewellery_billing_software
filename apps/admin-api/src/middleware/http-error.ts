// Deliberate, client-safe errors raised by route/service business logic.
//
// Anything thrown as an HttpError is considered an *expected* outcome whose
// message is safe to return to the caller (e.g. "Insufficient stock for X").
// Unexpected errors (database failures, connection errors, programming bugs)
// must NOT be thrown as HttpError — they stay plain Errors so the global error
// handler can mask them in production while logging full detail server-side.

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** 400 Bad Request — invalid/contradictory request state. */
export function badRequest(message: string): HttpError {
  return new HttpError(400, message);
}

/** 404 Not Found — the referenced record does not exist. */
export function notFound(message: string): HttpError {
  return new HttpError(404, message);
}

/** 409 Conflict — the operation conflicts with the record's current state. */
export function conflict(message: string): HttpError {
  return new HttpError(409, message);
}

/** 503 — a required external dependency is unavailable. */
export function serviceUnavailable(message: string): HttpError {
  return new HttpError(503, message);
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError;
}
