import { Request, Response, NextFunction } from 'express';
import { AppError } from '#errors/app-error.js';
import { ApiResponse } from '#shared/utils/api-response.js';
import { HttpStatus } from '#constants/http-status.js';
import { env } from '#config/env.config.js';
import { logger } from '#config/logger.config.js';

export const errorHandler = (
  err: Error | AppError,
  req: Request,
  res: Response,
  _next: NextFunction
): void => {
  if (res.headersSent) {
    return;
  }

  // 1. Operational AppErrors (safe to expose message & validation details)
  if (err instanceof AppError && err.isOperational) {
    ApiResponse.error(
      res,
      err.message,
      err.statusCode,
      err.errorCode,
      err.details,
      env.NODE_ENV === 'development' ? err.stack : undefined
    );
    return;
  }

  // 2. Malformed JSON Body
  if (err instanceof SyntaxError && 'body' in err) {
    ApiResponse.error(res, 'Invalid JSON body in request', HttpStatus.BAD_REQUEST, 'MALFORMED_JSON');
    return;
  }

  // 3. Body Parser Payload Too Large (413)
  if ((err as { type?: string; status?: number }).type === 'entity.too.large') {
    ApiResponse.error(
      res,
      'Request payload exceeds maximum allowed size',
      HttpStatus.PAYLOAD_TOO_LARGE,
      'PAYLOAD_TOO_LARGE'
    );
    return;
  }

  // 3. Unhandled / Non-Operational Server Exceptions (500)
  logger.error(
    {
      err: {
        message: err.message,
        stack: err.stack,
        name: err.name,
      },
      reqId: req.id,
      url: req.url,
      method: req.method,
    },
    'Unhandled Server Exception'
  );

  ApiResponse.error(
    res,
    env.NODE_ENV === 'production' ? 'An unexpected server error occurred' : err.message,
    HttpStatus.INTERNAL_SERVER_ERROR,
    'INTERNAL_SERVER_ERROR',
    undefined,
    env.NODE_ENV === 'development' ? err.stack : undefined
  );
};
