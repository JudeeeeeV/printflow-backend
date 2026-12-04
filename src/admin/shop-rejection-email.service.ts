import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { createTransport } from 'nodemailer';
import { SupabaseService } from '../supabase/supabase.service';

interface EmailJob {
  id: string;
  shop_id: string;
  shop_name: string;
  reason: string;
  claim_token: string;
}

type Outcome = 'sent' | 'retry' | 'failed';

function getMailSettings() {
  const {
    SMTP_HOST,
    SMTP_PORT,
    SMTP_USER,
    SMTP_PASS,
    SMTP_FROM,
    FRONTEND_URL,
  } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS || !SMTP_FROM || !FRONTEND_URL) {
    return null;
  }

  const port = Number(SMTP_PORT || '587');
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  let link: URL;
  try {
    link = new URL('/shop-dashboard', FRONTEND_URL);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(link.protocol)) return null;

  return {
    from: SMTP_FROM,
    link,
    transport: createTransport({
      host: SMTP_HOST,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    }),
  };
}

@Injectable()
export class ShopRejectionEmailService {
  private readonly logger = new Logger(ShopRejectionEmailService.name);
  private readonly settings = getMailSettings();

  constructor(private readonly supabase: SupabaseService) {
    if (!this.settings) {
      this.logger.warn(
        'Shop rejection emails will queue until SMTP and the frontend URL are configured.',
      );
    }
  }

  @Cron(CronExpression.EVERY_MINUTE, { waitForCompletion: true })
  async processQueue() {
    if (!this.settings) return;
    const client = this.supabase.getAdminClient();
    for (let count = 0; count < 10; count += 1) {
      const { data: job, error } = await client
        .rpc('claim_shop_rejection_email')
        .maybeSingle<EmailJob>();
      if (error) {
        this.logger.error('Could not claim a queued shop rejection email.');
        return;
      }
      if (!job) return;

      const outcome = await this.deliver(job, this.settings);
      const result = await client.rpc('finish_shop_rejection_email', {
        p_id: job.id,
        p_claim_token: job.claim_token,
        p_outcome: outcome,
      });
      if (result.error || result.data === null) {
        this.logger.error(
          `Could not record delivery outcome for shop rejection email ${job.id}.`,
        );
      } else if (result.data === 'failed') {
        this.logger.error(
          `Shop rejection email ${job.id} reached a terminal delivery failure.`,
        );
      }
    }
  }

  private async deliver(
    job: EmailJob,
    settings: NonNullable<ReturnType<typeof getMailSettings>>,
  ): Promise<Outcome> {
    try {
      const { data, error } = await this.supabase
        .getAdminClient()
        .auth.admin.getUserById(job.shop_id);
      if (error) return error.status === 404 ? 'failed' : 'retry';
      const owner = data.user;
      if (!owner?.email || !owner.email_confirmed_at) return 'failed';

      const result = await settings.transport.sendMail({
        from: settings.from,
        to: owner.email,
        messageId: `<shop-review-${job.id}@${settings.link.hostname}>`,
        subject: 'PrintFlow shop application rejected',
        text: [
          `Your PrintFlow application for ${job.shop_name} was rejected.`,
          `Reason from the reviewer:\n${job.reason}`,
          'If you have not already resubmitted, sign in to review the decision and submit your corrected application.',
          settings.link.href,
        ].join('\n\n'),
      });
      return result.accepted.length > 0 ? 'sent' : 'failed';
    } catch (error: unknown) {
      const responseCode: unknown =
        typeof error === 'object' && error !== null && 'responseCode' in error
          ? error.responseCode
          : undefined;
      return typeof responseCode === 'number' && responseCode >= 500
        ? 'failed'
        : 'retry';
    }
  }
}
