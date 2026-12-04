import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { lastValueFrom, of, throwError } from 'rxjs';
import { DaemonDevicesService } from '../daemon-devices/daemon-devices.service';
import { DeviceConnectionRegistry } from '../daemon-devices/device-connection.registry';
import { PrintableDocumentService } from '../orders/printable-document.service';
import { SupabaseService } from '../supabase/supabase.service';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import { AdminAuditService } from './admin-audit.service';
import {
  ADMIN_AUDIT_ROUTE,
  type AdminAuditRoute,
  AdminAuditUnavailableException,
} from './admin-audit';
import { AdminService } from './admin.service';
import { TotpEncryptionService } from './totp-encryption.service';

const actorId = '74c8750d-eeec-45b6-a998-052b2c446ef1';
const deviceId = 'dae3889d-d677-4766-af71-e67ddc1cc15c';
const auditContext = { actorId, requestId: 'test-request' };

function fixture() {
  const auditWrite = jest.fn().mockResolvedValue({ error: null });
  const deviceQuery = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    single: jest.fn().mockResolvedValue({
      data: { id: deviceId, revoked_at: null },
      error: null,
    }),
  };
  const supabase = {
    getAdminClient: () => ({ rpc: auditWrite, from: () => deviceQuery }),
  } as unknown as SupabaseService;
  const emit = jest.fn().mockReturnValue(true);
  const jwt = {} as JwtService;
  const devices = new DaemonDevicesService(supabase, jwt, {
    emit,
  } as unknown as DeviceConnectionRegistry);
  const audit = new AdminAuditService(supabase);
  const service = new AdminService(
    supabase,
    jwt,
    devices,
    {} as TotpEncryptionService,
    {} as PrintableDocumentService,
    audit,
  );

  return { service, audit, auditWrite, emit };
}

describe('Administrator audit events', () => {
  it('persists the rescan request before dispatch and records the result', async () => {
    const { service, auditWrite, emit } = fixture();
    await service.rescanDaemonDevice(deviceId, auditContext);

    expect(auditWrite).toHaveBeenNthCalledWith(1, 'record_admin_audit', {
      p_audit: auditContext,
      p_action: 'ADMIN_DEVICE_RESCAN_REQUEST',
      p_target_type: 'daemon_device',
      p_target_id: deviceId,
      p_outcome: 'SUCCESS',
      p_failure_code: null,
    });
    expect(auditWrite.mock.invocationCallOrder[0]).toBeLessThan(
      emit.mock.invocationCallOrder[0],
    );
    expect(emit.mock.invocationCallOrder[0]).toBeLessThan(
      auditWrite.mock.invocationCallOrder[1],
    );
    expect(auditWrite).toHaveBeenNthCalledWith(
      2,
      'record_admin_audit',
      expect.objectContaining({ p_action: 'ADMIN_DEVICE_RESCAN_DISPATCH' }),
    );
  });

  it('blocks printer dispatch when the request audit cannot be written', async () => {
    const { service, auditWrite, emit } = fixture();
    auditWrite.mockResolvedValueOnce({ error: { code: 'PFA01' } });

    await expect(
      service.rescanDaemonDevice(deviceId, auditContext),
    ).rejects.toBeInstanceOf(AdminAuditUnavailableException);
    expect(emit).not.toHaveBeenCalled();
  });

  it('records sanitized failures without copying request bodies or error details', async () => {
    const { audit, auditWrite } = fixture();
    const reflector = new Reflector();
    const interceptor = new AdminAuditInterceptor(audit, reflector);
    const handler = () => undefined;
    reflector.get = jest.fn().mockReturnValue({
      action: 'ADMIN_PASSWORD_CHECK',
      target: 'admin',
    } satisfies AdminAuditRoute);
    const error = new UnauthorizedException('request error details');
    const context = {
      getHandler: () => handler,
      switchToHttp: () => ({
        getRequest: () => ({
          requestId: auditContext.requestId,
          user: { sub: actorId },
          body: { email: 'student@example.test', password: 'test-fixture' },
        }),
      }),
    } as unknown as ExecutionContext;

    await expect(
      lastValueFrom(
        interceptor.intercept(context, {
          handle: () => throwError(() => error),
        }),
      ),
    ).rejects.toBe(error);
    expect(reflector.get).toHaveBeenCalledWith(ADMIN_AUDIT_ROUTE, handler);
    expect(auditWrite).toHaveBeenCalledTimes(1);
    expect(auditWrite).toHaveBeenCalledWith('record_admin_audit', {
      p_audit: {
        actorId: undefined,
        requestId: 'test-request',
        sourceIp: undefined,
      },
      p_action: 'ADMIN_PASSWORD_CHECK',
      p_target_type: 'admin',
      p_target_id: null,
      p_outcome: 'FAILURE',
      p_failure_code: 'AUTH_REJECTED',
    });

    auditWrite.mockClear();
    await expect(
      lastValueFrom(
        interceptor.intercept(context, { handle: () => of('done') }),
      ),
    ).resolves.toBe('done');
    expect(auditWrite).not.toHaveBeenCalled();
  });
});
