import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { catchError, throwError } from 'rxjs';

/** An error from the backend, with the server's message and HTTP status. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Turns HTTP failures into ApiError so components can show a readable message. */
export const apiErrorInterceptor: HttpInterceptorFn = (req, next) =>
  next(req).pipe(
    catchError((err: unknown) => {
      if (err instanceof HttpErrorResponse) {
        const body = err.error as { error?: unknown } | null;
        const message =
          typeof body?.error === 'string'
            ? body.error
            : err.status === 0
              ? 'Cannot reach the server. Is the backend running?'
              : `Request failed (${err.status})`;
        return throwError(() => new ApiError(message, err.status));
      }
      return throwError(() => err);
    })
  );

/** A message suitable for showing to the user. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong';
}
