import { createTransport } from 'nodemailer';
import { AdminService } from './admin.service';
import { ShopRejectionEmailService } from './shop-rejection-email.service';
import { createHash } from 'node:crypto';
import type { SupabaseService } from '../supabase/supabase.service';

jest.mock('nodemailer');

const job = {
  id: 'job-id',
  shop_id: 'shop-id',
  shop_name: 'Campus Print',
  reason: 'Upload a readable permit.',
  claim_token: 'claim-id',
};

describe('shop rejection email', () => {
  const testSettings = {
    SMTP_HOST: 'smtp.example.test',
    SMTP_PORT: '587',
    SMTP_USER: 'test-sender',
    SMTP_PASS: 'placeholder',
    SMTP_FROM: 'printflow@example.test',
    FRONTEND_URL: 'https://printflow.example.test',
  };
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = process.env;
    process.env = { ...originalEnv, ...testSettings };
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.resetAllMocks();
  });

  function setup(confirmed = true) {
    const sendMail = jest.fn();
    jest.mocked(createTransport).mockReturnValue({ sendMail } as never);
    const rpc = jest.fn().mockResolvedValue({ data: 'sent' });
    rpc.mockReturnValueOnce({ maybeSingle: async () => ({ data: job }) });
    rpc.mockReturnValueOnce(Promise.resolve({ data: 'sent' }));
    rpc.mockReturnValueOnce({ maybeSingle: async () => ({ data: null }) });
    const getUserById = jest.fn().mockResolvedValue({
      data: {
        user: {
          email: 'owner@example.test',
          email_confirmed_at: confirmed ? '2026-12-01T00:00:00Z' : null,
        },
      },
    });
    const client = { rpc, auth: { admin: { getUserById } } };
    const service = new ShopRejectionEmailService({
      getAdminClient: () => client,
    } as unknown as SupabaseService);
    return { service, sendMail, rpc, getUserById };
  }

  it('emails the confirmed owner with the saved reason and dashboard link', async () => {
    const { service, sendMail, rpc, getUserById } = setup();
    sendMail.mockResolvedValue({ accepted: ['owner@example.test'] });
    await service.processQueue();
    expect(getUserById).toHaveBeenCalledWith(job.shop_id);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'owner@example.test',
        text: expect.stringContaining(
          job.reason + '\n\nIf you have not already resubmitted',
        ),
      }),
    );
    expect(sendMail.mock.calls[0][0].text).toContain(
      'https://printflow.example.test/shop-dashboard',
    );
    expect(rpc).toHaveBeenCalledWith('finish_shop_rejection_email', {
      p_id: job.id,
      p_claim_token: job.claim_token,
      p_outcome: 'sent',
    });
  });

  it('records a temporary SMTP failure for retry', async () => {
    const { service, sendMail, rpc } = setup();
    sendMail.mockRejectedValue({ responseCode: 450 });
    await service.processQueue();
    expect(rpc).toHaveBeenCalledWith(
      'finish_shop_rejection_email',
      expect.objectContaining({ p_outcome: 'retry' }),
    );
  });

  it('skips delivery to unconfirmed accounts', async () => {
    const { service, sendMail, rpc } = setup(false);
    await service.processQueue();
    expect(sendMail).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith(
      'finish_shop_rejection_email',
      expect.objectContaining({ p_outcome: 'failed' }),
    );
  });
});

describe('admin application review', () => {
  it('rejects empty reasons and stale reviews before queueing an email', async () => {
    const permit = 'shop/current-permit.pdf';
    const current = createHash('sha256').update(permit).digest('hex');
    const rpc = jest.fn().mockResolvedValue({ data: true });
    const query = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: async () => ({ data: { business_permit_url: permit } }),
    };
    const supabase = { getAdminClient: () => ({ from: () => query, rpc }) };
    const service = new AdminService(
      supabase as unknown as SupabaseService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const auditContext = { actorId: 'admin', requestId: 'test-request' };
    await expect(
      service.verifyShop(
        job.shop_id,
        {
          status: 'REJECTED',
          reason: '  ',
          submissionVersion: current,
        },
        auditContext,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.verifyShop(
        job.shop_id,
        {
          status: 'REJECTED',
          reason: job.reason,
          submissionVersion: 'old',
        },
        auditContext,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(rpc).not.toHaveBeenCalled();
    await expect(
      service.verifyShop(
        job.shop_id,
        {
          status: 'REJECTED',
          reason: '  ' + job.reason + ' ',
          submissionVersion: current,
        },
        auditContext,
      ),
    ).resolves.toEqual({ verification_status: 'REJECTED', email_queued: true });
    expect(rpc).toHaveBeenCalledWith('review_audited_shop_application', {
      p_audit: auditContext,
      p_shop_id: job.shop_id,
      p_permit: permit,
      p_status: 'REJECTED',
      p_reason: job.reason,
    });
  });
});
