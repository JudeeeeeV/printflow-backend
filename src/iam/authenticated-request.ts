import type { Request } from 'express';

/** A request after SupabaseAuthGuard has attached the signed-in account. */
export type AuthenticatedRequest = Request & {
  user: { id: string; email?: string; role: string };
};
