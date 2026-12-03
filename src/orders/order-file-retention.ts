import { Logger } from '@nestjs/common';
import type { SupabaseService } from '../supabase/supabase.service';

/** Days a closed order keeps its documents and receipts (NFR-PRIV-01). */
export const ORDER_FILE_RETENTION_DAYS = 30;
const ORDERS_PER_RUN = 25;

interface ExpiredFile {
  order_id: string;
  bucket: 'assets' | 'receipts' | null;
  path: string | null;
}

/**
 * Deletes the files of orders closed longer than the retention period. The
 * database decides which orders are due; the order record itself is kept.
 * An order is only marked as done after storage confirms every deletion, so an
 * interrupted run is simply repeated.
 */
export async function deleteExpiredOrderFiles(
  supabase: SupabaseService,
  logger: Logger,
): Promise<number> {
  const client = supabase.getAdminClient();
  const { data, error } = (await client.rpc('list_expired_order_files', {
    p_days: ORDER_FILE_RETENTION_DAYS,
    p_orders: ORDERS_PER_RUN,
  })) as { data: ExpiredFile[] | null; error: unknown };
  if (error) {
    logger.error('Failed to find order files past the retention period.');
    return 0;
  }

  const orders = new Map<string, ExpiredFile[]>();
  for (const row of data || [])
    orders.set(row.order_id, [...(orders.get(row.order_id) || []), row]);

  let finished = 0;
  for (const [orderId, rows] of orders) {
    const paths = { assets: new Set<string>(), receipts: new Set<string>() };
    let readable = true;
    for (const { bucket, path } of rows) {
      if (!bucket || !path) continue;
      const stored = supabase.storagePath(path, bucket);
      if (stored) paths[bucket].add(stored);
      else readable = false;
    }
    // Never report a file as deleted when its location could not be read.
    let deleted = readable;
    for (const bucket of ['assets', 'receipts'] as const) {
      if (!deleted || !paths[bucket].size) continue;
      const { error: removeError } = await client.storage
        .from(bucket)
        .remove([...paths[bucket]]);
      if (removeError) deleted = false;
    }
    if (!deleted) {
      logger.error(`Could not delete the expired files of order ${orderId}.`);
      continue;
    }
    const { data: recorded, error: recordError } = (await client.rpc(
      'record_order_files_deleted',
      {
        p_order: orderId,
        p_days: ORDER_FILE_RETENTION_DAYS,
        p_files: paths.assets.size + paths.receipts.size,
      },
    )) as { data: unknown; error: unknown };
    if (recordError || recorded !== true)
      logger.error(`Could not record the file deletion of order ${orderId}.`);
    else finished += 1;
  }
  if (finished)
    logger.log(`Deleted the files of ${finished} order(s) past retention.`);
  return finished;
}
