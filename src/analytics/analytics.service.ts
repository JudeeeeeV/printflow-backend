import {
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import {
  manilaDay,
  resolveAnalyticsRange,
  type AnalyticsDateQuery,
} from './analytics-range';
import { DEFAULT_SHOP_TIMEZONE } from '../shops/shop-availability';

interface OrderStatus {
  state: string;
  payment_status?: string | null;
}

interface AnalyticsOrder extends OrderStatus {
  id: string;
  total: number | string | null;
  created_at: string;
  client_id: string;
  page_count: number | null;
  paper_size: string | null;
  print_color_mode: string | null;
  payment_method?: string | null;
  acceptance_status?: string | null;
  assets: Array<{ file_url: string | null }> | null;
}

const BATCH_SIZE = 500;
const csvDate = new Intl.DateTimeFormat('en-PH', {
  timeZone: DEFAULT_SHOP_TIMEZONE,
  dateStyle: 'short',
  timeStyle: 'medium',
});

function orderFilename(order: AnalyticsOrder, fallback: string): string {
  const url = order.assets?.[0]?.file_url;
  if (!url) return fallback;
  const encoded = url.split(/[?#]/)[0].split('/').at(-1) || '';
  let name = encoded;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    // Some legacy storage paths contain unescaped percent characters.
  }
  return name.match(/-\d{13}-(.+)$/)?.[1] || name || fallback;
}

function csvCell(value: string | number): string {
  const text = String(value);
  // Treat user-controlled fields as text when opened in a spreadsheet.
  const startsFormula =
    /^\s*[=+@-]/.test(text) ||
    ['\t', '\r', '\n'].some((prefix) => text.startsWith(prefix));
  const safe = typeof value === 'string' && startsFormula ? "'" + text : text;
  return '"' + safe.replace(/"/g, '""') + '"';
}

const isPaid = (order: OrderStatus): boolean =>
  order.payment_status === 'VERIFIED' || order.payment_status === 'COLLECTED';

const isActive = (order: OrderStatus): boolean =>
  !['DRAFT', 'CANCELLED', 'REJECTED', 'EXPIRED', 'COMPLETED'].includes(
    order.state,
  );

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(private readonly supabaseService: SupabaseService) {}

  private async readReportOrders(shopId: string, dates: AnalyticsDateQuery) {
    const range = resolveAnalyticsRange(dates);
    const supabase = this.supabaseService.getAdminClient();
    const { data: shop, error: shopError } = await supabase
      .from('shops')
      .select('id')
      .eq('id', shopId)
      .eq('verification_status', 'VERIFIED')
      .single();
    if (shopError || !shop) {
      throw new ForbiddenException('A verified shop account is required');
    }

    const orders: AnalyticsOrder[] = [];
    let cursor: AnalyticsOrder | undefined;
    for (;;) {
      let query = supabase
        .from('orders')
        .select(
          'id, total, created_at, state, client_id, page_count, paper_size, print_color_mode, payment_method, payment_status, acceptance_status, assets(file_url)',
        )
        .eq('shop_id', shopId)
        .neq('state', 'DRAFT')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(BATCH_SIZE);

      if (range.start) query = query.gte('created_at', range.start);
      if (range.endBefore) query = query.lt('created_at', range.endBefore);
      if (range.end) query = query.lte('created_at', range.end);
      if (cursor) {
        // Preserve PostgreSQL's timestamp precision and use the ID to break ties.
        const timestamp = '"' + cursor.created_at + '"';
        query = query.or(
          `created_at.lt.${timestamp},and(created_at.eq.${timestamp},id.lt.${cursor.id})`,
        );
      }

      const { data, error } = await query.returns<AnalyticsOrder[]>();
      if (error || !data) {
        this.logger.error('Failed to fetch analytics orders.');
        throw new InternalServerErrorException(
          'Failed to fetch analytics data',
        );
      }
      if (!data.length) break;
      orders.push(...data);
      cursor = data.at(-1);
    }
    return orders;
  }

  async exportShopAnalytics(shopId: string, dates: AnalyticsDateQuery = {}) {
    const orders = await this.readReportOrders(shopId, dates);
    const header =
      'Order ID,Client ID,Status,Payment Method,Payment Status,Shop Acceptance,Total,Pages,Date Created,File Name';
    const rows = orders.map((order) =>
      [
        order.id,
        order.client_id || '',
        order.state,
        order.payment_method || '',
        order.payment_status || '',
        order.acceptance_status || '',
        Number(order.total) || 0,
        Number(order.page_count) || 0,
        csvDate.format(new Date(order.created_at)),
        orderFilename(order, 'No File'),
      ]
        .map(csvCell)
        .join(','),
    );
    return [header, ...rows].join('\r\n');
  }

  async getShopAnalytics(shopId: string, dates: AnalyticsDateQuery = {}) {
    const allOrders = await this.readReportOrders(shopId, dates);

    // State classifications. Only a recorded handover completes an order;
    // reprints are attempts on the same order, so they never add orders,
    // pages or revenue.
    const completedStates = ['COMPLETED'];

    // Filter by category
    const paidOrders = allOrders.filter(isPaid);
    const completedOrders = allOrders.filter((o) =>
      completedStates.includes(String(o.state)),
    );
    const escrowOrders = allOrders.filter(
      (o) =>
        isActive(o) &&
        !isPaid(o) &&
        !['REFUND_DUE', 'REFUNDED'].includes(String(o.payment_status)),
    );
    const activeOrders = allOrders.filter(isActive);

    // --- KPI Metrics ---
    const totalRevenue = paidOrders.reduce(
      (sum, o) => sum + (Number(o.total) || 0),
      0,
    );
    const pendingRevenue = escrowOrders.reduce(
      (sum, o) => sum + (Number(o.total) || 0),
      0,
    );
    const totalPagesPrinted = completedOrders.reduce(
      (sum, o) => sum + (Number(o.page_count) || 0),
      0,
    );
    const averageOrderValue =
      paidOrders.length > 0 ? totalRevenue / paidOrders.length : 0;
    const activeQueueCount = activeOrders.length;
    const uniqueCustomers = new Set(allOrders.map((o) => o.client_id)).size;

    // --- Distribution Metrics (from paid orders) ---
    const colorSplit = { color: 0, bw: 0 };
    paidOrders.forEach((o) => {
      if (o.print_color_mode === 'COLOR') {
        colorSplit.color++;
      } else {
        colorSplit.bw++;
      }
    });

    const paperSplit: Record<string, number> = { SHORT: 0, A4: 0, LONG: 0 };
    paidOrders.forEach((o) => {
      const size = o.paper_size || 'A4';
      paperSplit[size] = (paperSplit[size] || 0) + 1;
    });

    // --- Time-Series: Daily Revenue + Daily Pages ---
    const timeSeriesMap = new Map<string, { revenue: number; pages: number }>();
    allOrders.forEach((order) => {
      const dateStr = manilaDay(order.created_at);
      const existing = timeSeriesMap.get(dateStr) || { revenue: 0, pages: 0 };

      if (isPaid(order)) {
        existing.revenue += Number(order.total) || 0;
      }
      if (completedStates.includes(order.state)) {
        existing.pages += Number(order.page_count) || 0;
      }

      timeSeriesMap.set(dateStr, existing);
    });

    const printVolumeOverTime = Array.from(timeSeriesMap.entries())
      .map(([date, data]) => ({
        date,
        revenue: Math.round(data.revenue * 100) / 100,
        pages: data.pages,
      }))
      .reverse();

    // --- Recent Orders (top 10 for the data table) ---
    const recentOrders = allOrders.slice(0, 10).map((order) => {
      const fileName = orderFilename(order, 'Unknown File');
      return {
        id: order.id,
        fileName,
        state: order.state,
        paymentMethod: String(order.payment_method || 'GCASH'),
        paymentStatus: String(order.payment_status || 'REVIEW_REQUIRED'),
        acceptanceStatus: String(order.acceptance_status || 'PENDING'),
        total: Number(order.total) || 0,
        pageCount: Number(order.page_count) || 0,
        clientId: order.client_id,
        createdAt: order.created_at,
      };
    });

    return {
      totalRevenue: totalRevenue.toFixed(2),
      pendingRevenue: pendingRevenue.toFixed(2),
      totalPagesPrinted,
      averageOrderValue: averageOrderValue.toFixed(2),
      activeQueueCount,
      uniqueCustomers,
      completedOrdersCount: allOrders.filter(
        (order) => order.state === 'COMPLETED',
      ).length,
      colorSplit,
      paperSplit,
      printVolumeOverTime,
      recentOrders,
    };
  }
}
