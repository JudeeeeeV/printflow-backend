import {
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';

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

  async getShopAnalytics(shopId: string, startDate?: string, endDate?: string) {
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

    // Query all non-draft orders for the shop with expanded fields
    let query = supabase
      .from('orders')
      .select(
        'id, total, created_at, state, client_id, page_count, paper_size, print_color_mode, payment_method, payment_status, acceptance_status, assets(file_url)',
      )
      .eq('shop_id', shopId)
      .neq('state', 'DRAFT')
      .order('created_at', { ascending: false });

    if (startDate) {
      query = query.gte('created_at', startDate);
    }
    if (endDate) {
      query = query.lte('created_at', endDate);
    }

    const { data: orders, error } = await query;

    if (error) {
      this.logger.error('Failed to fetch analytics: ' + error.message);
      throw new InternalServerErrorException('Failed to fetch analytics data');
    }

    const allOrders = (orders || []) as AnalyticsOrder[];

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
      const dateStr = new Date(order.created_at).toLocaleDateString('en-US', {
        month: 'short',
        day: '2-digit',
      });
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

    if (printVolumeOverTime.length === 0) {
      printVolumeOverTime.push({ date: 'Today', revenue: 0, pages: 0 });
    }

    // --- Recent Orders (top 10 for the data table) ---
    const recentOrders = allOrders.slice(0, 10).map((order) => {
      let fileName = 'Unknown File';
      if (order.assets && order.assets.length > 0 && order.assets[0].file_url) {
        const urlParts = order.assets[0].file_url.split('/');
        const rawName = decodeURIComponent(urlParts[urlParts.length - 1]);
        const match = rawName.match(/-\d{13}-(.+)$/);
        fileName = match ? match[1] : rawName;
      }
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
