import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  HttpException,
  ServiceUnavailableException,
  SetMetadata,
} from '@nestjs/common';
import type { Request } from 'express';

export type AdminAuditAction =
  | 'ADMIN_PASSWORD_CHECK'
  | 'ADMIN_2FA_ENROLL'
  | 'ADMIN_2FA_VERIFY'
  | 'ADMIN_SIGN_OUT'
  | 'ADMIN_SHOP_REVIEW'
  | 'ADMIN_SHOP_APPROVE'
  | 'ADMIN_SHOP_REJECT'
  | 'ADMIN_DISPUTE_APPROVE'
  | 'ADMIN_DISPUTE_UPHOLD'
  | 'ADMIN_CREATE'
  | 'ADMIN_DEVICE_REVOKE'
  | 'ADMIN_DEVICE_RESCAN_REQUEST'
  | 'ADMIN_DEVICE_RESCAN_DISPATCH';

export type AdminAuditTarget = 'admin' | 'shop' | 'order' | 'daemon_device';

export interface AdminAuditContext {
  actorId?: string;
  requestId: string;
  sourceIp?: string;
}

export type AdminAuditRequest = Request & {
  user?: { sub?: string };
  requestId?: string;
};

export const ADMIN_AUDIT_ROUTE = Symbol('adminAuditRoute');
export interface AdminAuditRoute {
  action: AdminAuditAction;
  target: AdminAuditTarget;
}

export const AuditAdminAction = (
  action: AdminAuditAction,
  target: AdminAuditTarget,
) =>
  SetMetadata(ADMIN_AUDIT_ROUTE, { action, target } satisfies AdminAuditRoute);

export function adminAuditContext(
  request: AdminAuditRequest,
): AdminAuditContext {
  const requestId = request.requestId;
  const safeRequestId =
    requestId && /^[A-Za-z0-9._-]{1,100}$/.test(requestId)
      ? requestId
      : randomUUID();
  request.requestId = safeRequestId;
  return {
    actorId: request.user?.sub,
    requestId: safeRequestId,
    sourceIp: request.ip && isIP(request.ip) ? request.ip : undefined,
  };
}

export class AdminAuditUnavailableException extends ServiceUnavailableException {
  constructor() {
    super(
      'The administrator audit record could not be saved. Try again shortly.',
    );
  }
}

export function checkAdminAuditError(error?: { code?: string } | null) {
  if (error?.code === 'PFA01' || error?.code === 'PGRST202') {
    throw new AdminAuditUnavailableException();
  }
}

export function auditFailureCode(error: unknown): string {
  if (error instanceof AdminAuditUnavailableException)
    return 'AUDIT_UNAVAILABLE';
  if (!(error instanceof HttpException)) return 'SERVER_ERROR';
  switch (error.getStatus()) {
    case 400:
      return 'INVALID_INPUT';
    case 401:
    case 403:
      return 'AUTH_REJECTED';
    case 404:
      return 'TARGET_NOT_FOUND';
    case 409:
      return 'CONFLICT';
    default:
      return 'SERVER_ERROR';
  }
}
