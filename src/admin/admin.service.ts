import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import * as bcrypt from 'bcrypt';
import * as speakeasy from 'speakeasy';
import * as qrcode from 'qrcode';
import { JwtService } from '@nestjs/jwt';
import { DaemonDevicesService } from '../daemon-devices/daemon-devices.service';
import { TotpEncryptionService } from './totp-encryption.service';
import { createHash, randomUUID } from 'node:crypto';
import { PrintableDocumentService } from '../orders/printable-document.service';
import { validateStoredOrderDocument } from '../orders/stored-order-document';
import { applyAdminOrderDecision } from '../orders/payment-workflow';
import { checkAdminAuditError, type AdminAuditContext } from './admin-audit';
import { AdminAuditService } from './admin-audit.service';
import { VerifyShopDto } from './dto/verify-shop.dto';

/** supabase-js types RPC results as `any`. */
interface RpcResult {
  data: unknown;
  error: { message: string; code?: string } | null;
}

interface AdminRow {
  id: string;
  email: string;
  password_hash: string;
  is_2fa_enabled: boolean | null;
  two_factor_secret?: string | null;
  two_factor_secret_encrypted?: string | null;
}

export interface StoredShop {
  id: string;
  business_permit_url: string | null;
  [column: string]: unknown;
}

function permitVersion(path: string | null): string {
  return createHash('sha256')
    .update(path ?? '')
    .digest('hex');
}

interface DisputedOrder {
  id: string;
  payment_receipts: Array<{
    receipt_url: string | null;
    [column: string]: unknown;
  }> | null;
  [column: string]: unknown;
}

@Injectable()
export class AdminService {
  constructor(
    private supabaseService: SupabaseService,
    private jwtService: JwtService,
    private daemonDevicesService: DaemonDevicesService,
    private totpEncryption: TotpEncryptionService,
    private printableDocuments: PrintableDocumentService,
    private auditService: AdminAuditService,
  ) {}

  getDaemonDevices() {
    return this.daemonDevicesService.listAll();
  }

  revokeDaemonDevice(deviceId: string, context: AdminAuditContext) {
    return this.daemonDevicesService.revokeAsAdmin(deviceId, context);
  }

  async rescanDaemonDevice(deviceId: string, context: AdminAuditContext) {
    const event = {
      context,
      target: 'daemon_device',
      targetId: deviceId,
      outcome: 'SUCCESS',
    } as const;
    const result = await this.daemonDevicesService.requestPrinterRescanAsAdmin(
      deviceId,
      () =>
        this.auditService.record({
          ...event,
          action: 'ADMIN_DEVICE_RESCAN_REQUEST',
        }),
    );
    await this.auditService.tryRecord({
      ...event,
      action: 'ADMIN_DEVICE_RESCAN_DISPATCH',
    });
    return result;
  }

  async login(email: string, passwordPlain: string, audit: AdminAuditContext) {
    const supabase = this.supabaseService.getAdminClient();

    const { data: admin, error } = await supabase
      .from('admins')
      .select('*')
      .eq('email', email)
      .single<AdminRow>();

    if (error || !admin) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isMatch = await bcrypt.compare(passwordPlain, admin.password_hash);
    if (!isMatch) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const challengeId = randomUUID();
    const secret = admin.is_2fa_enabled
      ? null
      : speakeasy.generateSecret({
          name: `PrintFlow Admin (${email})`,
        });
    const qrCodeUrl = secret
      ? await qrcode.toDataURL(secret.otpauth_url!)
      : null;
    const { error: challengeError } = await supabase.rpc(
      'begin_audited_admin_login',
      {
        p_challenge_hash: this.hashTokenId(challengeId),
        p_setup: Boolean(secret),
        p_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        p_encrypted_seed: secret
          ? this.totpEncryption.encrypt(secret.base32)
          : null,
        p_audit: { ...audit, actorId: admin.id },
      },
    );
    checkAdminAuditError(challengeError);
    if (challengeError)
      throw new InternalServerErrorException(
        'Failed to create login challenge',
      );

    const tempToken = this.jwtService.sign(
      {
        sub: admin.id,
        email: admin.email,
        tokenType: 'admin-temp',
        jti: challengeId,
      },
      { expiresIn: '15m' },
    );

    if (secret) {
      return {
        requires_setup: true,
        temp_token: tempToken,
        qr_code_url: qrCodeUrl,
        secret: secret.base32,
      };
    }
    return { requires_2fa: true, temp_token: tempToken };
  }

  setup2FA(
    adminId: string,
    token: string,
    challengeId: string,
    audit: AdminAuditContext,
  ) {
    return this.complete2FA(adminId, token, challengeId, true, audit);
  }

  verify2FA(
    adminId: string,
    token: string,
    challengeId: string,
    audit: AdminAuditContext,
  ) {
    return this.complete2FA(adminId, token, challengeId, false, audit);
  }

  private async complete2FA(
    adminId: string,
    token: string,
    challengeId: string,
    setup: boolean,
    audit: AdminAuditContext,
  ) {
    const supabase = this.supabaseService.getAdminClient();
    if (!challengeId)
      throw new UnauthorizedException('Login challenge is missing');
    const challengeHash = this.hashTokenId(challengeId);
    const { data: reserved, error: reserveError } = (await supabase.rpc(
      'reserve_admin_2fa_attempt',
      {
        p_admin_id: adminId,
        p_challenge_hash: challengeHash,
      },
    )) as RpcResult;
    if (reserveError)
      throw new InternalServerErrorException(
        'Failed to validate login challenge',
      );
    if (reserved !== true)
      throw new UnauthorizedException(
        'Login challenge expired, consumed, or locked. Sign in again.',
      );
    const { data: admin } = await supabase
      .from('admins')
      .select('*')
      .eq('id', adminId)
      .single<AdminRow>();

    const secret = admin ? this.readTotpSecret(admin) : null;
    if (!admin || !secret || Boolean(admin.is_2fa_enabled) === setup) {
      throw new BadRequestException('Invalid state');
    }

    const time = Math.floor(Date.now() / 1000);
    const verified = speakeasy.totp.verifyDelta({
      secret,
      encoding: 'base32',
      token,
      window: 1,
      time,
    });
    if (!verified) {
      throw new UnauthorizedException('Invalid TOTP token');
    }

    const tokenId = randomUUID();
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    // Sign before committing so a signing failure cannot consume a challenge.
    const accessToken = this.jwtService.sign({
      sub: admin.id,
      email: admin.email,
      role: 'ADMIN',
      tokenType: 'admin-access',
      jti: tokenId,
    });
    const { data: completed, error: completeError } = (await supabase.rpc(
      'complete_audited_admin_2fa',
      {
        p_audit: { ...audit, actorId: adminId },
        p_challenge_hash: challengeHash,
        p_totp_step: Math.floor(time / 30) + verified.delta,
        p_setup: setup,
        p_expected_secret:
          admin.two_factor_secret_encrypted || admin.two_factor_secret,
        p_encrypted_secret:
          admin.two_factor_secret_encrypted ||
          this.totpEncryption.encrypt(secret),
        p_session_hash: this.hashTokenId(tokenId),
        p_session_expires_at: expiresAt,
      },
    )) as RpcResult;
    checkAdminAuditError(completeError);
    if (completeError)
      throw new InternalServerErrorException('Failed to complete 2FA');
    if (completed !== true)
      throw new UnauthorizedException(
        'This code or login challenge was already used or changed. Sign in again.',
      );
    return { access_token: accessToken };
  }

  private readTotpSecret(admin: {
    two_factor_secret?: string | null;
    two_factor_secret_encrypted?: string | null;
  }): string | null {
    if (admin.two_factor_secret_encrypted) {
      try {
        return this.totpEncryption.decrypt(admin.two_factor_secret_encrypted);
      } catch {
        throw new InternalServerErrorException('Unable to read 2FA settings');
      }
    }
    return admin.two_factor_secret || null;
  }

  async revokeSession(
    tokenId: string,
    audit: AdminAuditContext,
  ): Promise<void> {
    const result = await this.supabaseService
      .getAdminClient()
      .rpc('revoke_audited_admin_session', {
        p_session_hash: this.hashTokenId(tokenId),
        p_audit: audit,
      });
    checkAdminAuditError(result.error);
    if (result.error)
      throw new InternalServerErrorException('Failed to sign out');
    if (result.data !== true)
      throw new UnauthorizedException('Admin session is no longer active');
  }

  private hashTokenId(tokenId: string): string {
    return createHash('sha256').update(tokenId, 'utf8').digest('hex');
  }

  async getPendingShops() {
    await this.supabaseService.ensurePrivateBucket('permits');
    const supabase = this.supabaseService.getAdminClient();
    const { data, error } = await supabase
      .from('shops')
      .select('*')
      .eq('verification_status', 'PENDING_REVIEW');

    if (error) throw new InternalServerErrorException(error.message);
    return Promise.all(
      ((data || []) as StoredShop[]).map(async (shop) => ({
        ...shop,
        submission_version: permitVersion(shop.business_permit_url),
        business_permit_url: await this.supabaseService.createSignedStorageUrl(
          'permits',
          shop.business_permit_url,
          300,
        ),
      })),
    );
  }

  async verifyShop(
    shopId: string,
    decision: VerifyShopDto,
    audit: AdminAuditContext,
  ) {
    const { status, submissionVersion } = decision;
    const reason = status === 'REJECTED' ? decision.reason?.trim() : null;
    if (
      status === 'REJECTED' &&
      (!reason || Array.from(reason).length > 1000)
    ) {
      throw new BadRequestException(
        'Enter a rejection reason of 1–1,000 characters.',
      );
    }

    const supabase = this.supabaseService.getAdminClient();
    const { data: shop, error: lookupError } = await supabase
      .from('shops')
      .select('business_permit_url')
      .eq('id', shopId)
      .eq('verification_status', 'PENDING_REVIEW')
      .maybeSingle<Pick<StoredShop, 'business_permit_url'>>();
    if (lookupError) {
      throw new InternalServerErrorException(
        'Could not load the pending application.',
      );
    }
    if (
      !shop ||
      permitVersion(shop.business_permit_url) !== submissionVersion
    ) {
      throw new ConflictException(
        'The application changed. Refresh and review the current submission.',
      );
    }

    const result = await supabase.rpc('review_audited_shop_application', {
      p_audit: audit,
      p_shop_id: shopId,
      p_permit: shop.business_permit_url,
      p_status: status,
      p_reason: reason ?? null,
    });
    checkAdminAuditError(result.error);
    const saved: unknown = result.data;
    if (result.error) {
      throw new InternalServerErrorException(
        'Could not save the application decision.',
      );
    }
    if (saved !== true) {
      throw new ConflictException(
        'The application changed. Refresh and review the current submission.',
      );
    }
    return { verification_status: status, email_queued: status === 'REJECTED' };
  }

  async addAdmin(
    email: string,
    plainPassword: string,
    audit: AdminAuditContext,
  ) {
    const supabase = this.supabaseService.getAdminClient();
    const passwordHash = await bcrypt.hash(plainPassword, 10);

    const { error } = await supabase.rpc('create_audited_admin', {
      p_email: email,
      p_password_hash: passwordHash,
      p_audit: audit,
    });
    checkAdminAuditError(error);

    if (error) {
      if (error.code === '23505') {
        throw new BadRequestException('Admin with this email already exists.');
      }
      throw new InternalServerErrorException('Could not create administrator');
    }

    return { message: 'Admin created successfully' };
  }

  async getDisputes() {
    await this.supabaseService.ensurePrivateBucket('receipts');
    const supabase = this.supabaseService.getAdminClient();
    const { data, error } = await supabase
      .from('orders')
      .select('*, shops(name), payment_receipts(*)')
      .eq('payment_status', 'DISPUTED')
      .order('created_at', { ascending: false });

    if (error) throw new InternalServerErrorException(error.message);
    return Promise.all(
      ((data || []) as DisputedOrder[]).map(async (order) => ({
        ...order,
        payment_receipts: await Promise.all(
          (order.payment_receipts || []).map(async (receipt) => ({
            ...receipt,
            receipt_url: await this.supabaseService.createSignedStorageUrl(
              'receipts',
              receipt.receipt_url,
              300,
            ),
          })),
        ),
      })),
    );
  }

  async forceApproveOrder(
    orderId: string,
    adminId: string,
    receiptId: string,
    confirmed: boolean | undefined,
    audit: AdminAuditContext,
  ) {
    const supabase = this.supabaseService.getAdminClient();
    const { data: owned, error } = await supabase
      .from('orders')
      .select('id, state, shop_id')
      .eq('id', orderId)
      .single();
    if (error || !owned) throw new NotFoundException('Order not found.');
    if (
      !['CANCELLED', 'REJECTED', 'EXPIRED', 'COMPLETED'].includes(owned.state)
    ) {
      const { data: shop, error: shopError } = await supabase
        .from('shops')
        .select('id')
        .eq('id', owned.shop_id)
        .eq('verification_status', 'VERIFIED')
        .single();
      if (shopError || !shop)
        throw new ConflictException(
          'The shop must be verified before authorizing production.',
        );
      await validateStoredOrderDocument(
        this.supabaseService,
        this.printableDocuments,
        orderId,
      );
    }
    const order = await applyAdminOrderDecision(
      this.supabaseService,
      orderId,
      { ...audit, actorId: adminId },
      'ADMIN_VERIFY',
      { receiptId, confirmed },
    );
    return {
      message:
        'Payment verified. Eligible GCash orders are authorized for production.',
      state: order.state,
      order,
    };
  }

  async upholdRejection(
    orderId: string,
    adminId: string,
    receiptId: string,
    reason: string | undefined,
    audit: AdminAuditContext,
  ) {
    const order = await applyAdminOrderDecision(
      this.supabaseService,
      orderId,
      { ...audit, actorId: adminId },
      'ADMIN_REJECT',
      { receiptId, reason },
    );
    return {
      message:
        'Receipt rejection upheld. Eligible orders receive a new retry deadline.',
      state: order.state,
      order,
    };
  }
}
