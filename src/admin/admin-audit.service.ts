import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import {
  adminAuditContext,
  AdminAuditUnavailableException,
  auditFailureCode,
  type AdminAuditAction,
  type AdminAuditContext,
  type AdminAuditRequest,
  type AdminAuditRoute,
  type AdminAuditTarget,
} from './admin-audit';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

interface AuditEvent {
  context: AdminAuditContext;
  action: AdminAuditAction;
  target: AdminAuditTarget;
  targetId?: string;
  outcome: 'SUCCESS' | 'FAILURE';
  failureCode?: string;
}

@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger(AdminAuditService.name);

  constructor(private readonly supabase: SupabaseService) {}

  async record(event: AuditEvent): Promise<void> {
    try {
      const { error } = await this.supabase
        .getAdminClient()
        .rpc('record_admin_audit', {
          p_audit: event.context,
          p_action: event.action,
          p_target_type: event.target,
          p_target_id: event.targetId ?? null,
          p_outcome: event.outcome,
          p_failure_code: event.failureCode ?? null,
        });
      if (error) throw new AdminAuditUnavailableException();
    } catch {
      throw new AdminAuditUnavailableException();
    }
  }

  async tryRecord(event: AuditEvent): Promise<void> {
    try {
      await this.record(event);
    } catch {
      this.logger.error(
        'Unable to persist administrator audit event [action=' +
          event.action +
          ', outcome=' +
          event.outcome +
          ', requestId=' +
          event.context.requestId +
          '].',
      );
    }
  }

  async recordFailure(
    route: AdminAuditRoute,
    request: AdminAuditRequest,
    error: unknown,
    authenticated = true,
  ) {
    const context = adminAuditContext(request);
    if (!authenticated) context.actorId = undefined;
    const id = request.params?.id;
    const targetId =
      route.target === 'admin' && route.action !== 'ADMIN_CREATE'
        ? context.actorId
        : id;
    const body: unknown = request.body;
    const status =
      typeof body === 'object' && body !== null && 'status' in body
        ? body.status
        : undefined;
    let action = route.action;
    if (action === 'ADMIN_SHOP_REVIEW') {
      if (status === 'VERIFIED') action = 'ADMIN_SHOP_APPROVE';
      if (status === 'REJECTED') action = 'ADMIN_SHOP_REJECT';
    }
    await this.tryRecord({
      context,
      action,
      target: route.target,
      targetId:
        typeof targetId === 'string' && UUID.test(targetId)
          ? targetId
          : undefined,
      outcome: 'FAILURE',
      failureCode: auditFailureCode(error),
    });
  }
}
