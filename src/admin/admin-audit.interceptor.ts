import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, concatMap, from, throwError } from 'rxjs';
import {
  ADMIN_AUDIT_ROUTE,
  type AdminAuditRequest,
  type AdminAuditRoute,
} from './admin-audit';
import { AdminAuditService } from './admin-audit.service';

@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly audit: AdminAuditService,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler<unknown>) {
    const route = this.reflector.get<AdminAuditRoute>(
      ADMIN_AUDIT_ROUTE,
      context.getHandler(),
    );
    if (!route) return next.handle();

    const request = context.switchToHttp().getRequest<AdminAuditRequest>();
    // Successful state changes write their event in the database transaction.
    return next
      .handle()
      .pipe(
        catchError((error: unknown) =>
          from(
            this.audit.recordFailure(
              route,
              request,
              error,
              route.action !== 'ADMIN_PASSWORD_CHECK',
            ),
          ).pipe(concatMap(() => throwError(() => error))),
        ),
      );
  }
}
