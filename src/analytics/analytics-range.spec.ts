import { createClient } from '@supabase/supabase-js';
import { AnalyticsService } from './analytics.service';
import { manilaDay, resolveAnalyticsRange } from './analytics-range';
import type { SupabaseService } from '../supabase/supabase.service';

describe('analytics reporting dates', () => {
  const day = { dateFrom: '2026-12-04', dateTo: '2026-12-04' };

  it('uses an inclusive start and exclusive next Manila midnight', () => {
    expect(resolveAnalyticsRange(day)).toEqual({
      start: '2026-12-03T16:00:00.000Z',
      endBefore: '2026-12-04T16:00:00.000Z',
    });
    expect(manilaDay('2026-12-03T16:00:00Z')).toBe('2026-12-04');
    expect(manilaDay('2026-12-04T15:59:59.999999Z')).toBe('2026-12-04');
    expect(manilaDay('2026-12-04T16:00:00Z')).toBe('2026-12-05');
  });

  it.each([
    { dateFrom: '2026-12-04' },
    { dateFrom: ['2026-12-04', '2026-12-01'], dateTo: '2026-12-04' },
    { dateFrom: '2026-02-29', dateTo: '2026-03-01' },
    { ...day, dateFrom: '2026-12-05' },
    { ...day, startDate: '2026-12-03T16:00:00.000Z' },
    { endDate: 'nonsense' },
  ])('rejects an invalid or ambiguous range', (query) => {
    expect(() => resolveAnalyticsRange(query)).toThrow();
  });

  it('keeps the semantics of legacy ISO bounds', () => {
    const endDate = '2026-12-04T16:00:00.123456Z';
    expect(resolveAnalyticsRange({ endDate })).toEqual({ end: endDate });
    expect(() =>
      resolveAnalyticsRange({
        startDate: endDate,
        endDate: '2026-12-04T15:00:00Z',
      }),
    ).toThrow();
  });

  const makeOrder = (
    id: string,
    created_at: string,
    shop_id = 'shop',
    state = 'COMPLETED',
  ) => ({
    id,
    created_at,
    shop_id,
    state,
    total: 1,
    client_id: 'student',
    page_count: 2,
    payment_status: 'COLLECTED',
    paper_size: 'A4',
    print_color_mode: 'BLACK_AND_WHITE',
    assets: [{ file_url: 'student/%3Dexample.pdf' }],
  });

  function fixture(orders: ReturnType<typeof makeOrder>[]) {
    const reads: URLSearchParams[] = [];
    const client = createClient('https://supabase.example.test', 'test-key', {
      auth: { autoRefreshToken: false, persistSession: false },
      global: {
        fetch: async (input) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const params = url.searchParams;
          if (url.pathname.endsWith('/shops')) {
            return Response.json(
              params.get('id') === 'eq.shop' ? { id: 'shop' } : null,
            );
          }
          reads.push(params);
          const [from, until] = params.getAll('created_at');
          const cursor = params
            .get('or')
            ?.match(
              /created_at\.lt\."([^"]+)",and\(created_at\.eq\."[^"]+",id\.lt\.([^)]+)\)/,
            );
          const matched = orders
            .filter((order) => {
              if (
                params.get('shop_id') !== 'eq.' + order.shop_id ||
                params.get('state') === 'neq.' + order.state
              )
                return false;
              const timestamp = Date.parse(order.created_at);
              if (from && timestamp < Date.parse(from.slice(4))) return false;
              if (until && timestamp >= Date.parse(until.slice(3)))
                return false;
              return (
                !cursor ||
                order.created_at < cursor[1] ||
                (order.created_at === cursor[1] && order.id < cursor[2])
              );
            })
            .sort(
              (a, b) =>
                b.created_at.localeCompare(a.created_at) ||
                b.id.localeCompare(a.id),
            );
          return Response.json(matched.slice(0, Number(params.get('limit'))));
        },
      },
    });
    const service = new AnalyticsService({
      getAdminClient: () => client,
    } as unknown as SupabaseService);
    return { service, reads };
  }

  it('shares the range and shop scope between metrics and CSV across tied timestamps and multiple batches', async () => {
    const orders = Array.from({ length: 1001 }, (_, index) =>
      makeOrder(
        'in-' + String(index).padStart(4, '0'),
        '2026-12-03T16:00:00.000Z',
      ),
    );
    const { service, reads } = fixture([
      ...orders,
      makeOrder('in-last', '2026-12-04T15:59:59.999Z'),
      makeOrder('next-day', '2026-12-04T16:00:00.000Z'),
      makeOrder('prior-day', '2026-12-03T15:59:59.999Z'),
      makeOrder('other-shop', '2026-12-04T01:00:00.000Z', 'other'),
      makeOrder('draft', '2026-12-04T01:00:00.000Z', 'shop', 'DRAFT'),
    ]);
    await expect(
      service.exportShopAnalytics('other', day),
    ).rejects.toMatchObject({ status: 403 });
    const analytics = await service.getShopAnalytics('shop', day);
    const csv = await service.exportShopAnalytics('shop', day);
    expect(analytics.totalRevenue).toBe('1002.00');
    expect(analytics.printVolumeOverTime).toEqual([
      { date: '2026-12-04', revenue: 1002, pages: 2004 },
    ]);
    expect(analytics.recentOrders[0].id).toBe('in-last');
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(1003);
    expect(new Set(lines.slice(1).map((line) => line.split(',')[0])).size).toBe(
      1002,
    );
    expect(csv).toContain('"\'=example.pdf"');
    expect(csv).not.toMatch(/next-day|prior-day|other-shop|draft/);
    expect(reads.length).toBe(8);
    for (const query of reads) {
      expect(query.get('shop_id')).toBe('eq.shop');
      expect(query.get('order')).toBe('created_at.desc,id.desc');
      expect(query.getAll('created_at')).toEqual([
        'gte.2026-12-03T16:00:00.000Z',
        'lt.2026-12-04T16:00:00.000Z',
      ]);
    }
  });

  it('keeps matching month and day separate across years and returns empty reports', async () => {
    const { service } = fixture([
      makeOrder('first', '2025-12-04T01:00:00Z'),
      makeOrder('second', '2026-12-04T01:00:00Z'),
    ]);
    const all = await service.getShopAnalytics('shop');
    expect(all.printVolumeOverTime.map((point) => point.date)).toEqual([
      '2025-12-04',
      '2026-12-04',
    ]);
    expect(
      (
        await service.getShopAnalytics('shop', {
          dateFrom: '2027-01-01',
          dateTo: '2027-01-01',
        })
      ).printVolumeOverTime,
    ).toEqual([]);
  });
});
