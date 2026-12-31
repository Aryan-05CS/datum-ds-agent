export interface SampleDatasetSpec {
  id: string;
  title: string;
  filename: string;
  summary: string;
  csv: string;
}

function createSeededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function buildEcommerceOrdersCsv(): string {
  const rand = createSeededRandom(4217);
  const header = [
    'order_id',
    'order_date',
    'region',
    'channel',
    'category',
    'units',
    'unit_price',
    'discount_pct',
    'shipping_days',
    'customer_rating',
    'order_revenue',
    'currency',
  ];
  const regions = ['North America', 'Europe', 'APAC', 'LATAM'];
  const channels = ['Organic Search', 'Paid Social', 'Email', 'Marketplace', 'Direct'];
  const categories = ['Electronics', 'Home Goods', 'Apparel', 'Accessories'];
  const basePrice: Record<string, number> = {
    Electronics: 215,
    'Home Goods': 88,
    Apparel: 54,
    Accessories: 32,
  };

  const lines: string[] = [header.join(',')];
  const startMs = Date.parse('2026-01-04');

  for (let i = 1; i <= 160; i++) {
    const orderId = `ORD-${String(10000 + i)}`;
    const dayOffset = Math.floor(rand() * 340);
    const date = new Date(startMs + dayOffset * 86400000).toISOString().slice(0, 10);
    const region = regions[Math.floor(rand() * regions.length)];
    const channel = channels[Math.floor(rand() * channels.length)];
    const category = categories[Math.floor(rand() * categories.length)];
    let units = 1 + Math.floor(rand() * 5);
    let unitPrice = basePrice[category] * (0.82 + rand() * 0.42);
    const discountPct = rand() < 0.08 ? '' : String(Math.round((rand() * 24) * 10) / 10);
    const discountNum = discountPct === '' ? 0 : Number(discountPct);

    // Inject realistic wholesale outliers
    if (i === 18 || i === 74 || i === 131) {
      units = 28 + Math.floor(rand() * 14);
      unitPrice = unitPrice * 1.15;
    }
    // Inject shipping delays with slight correlation to APAC/LATAM
    const regionDelay = region === 'APAC' || region === 'LATAM' ? 2.4 : 0.4;
    let shippingDays = Math.max(1, Math.round((2 + regionDelay + rand() * 4.5) * 10) / 10);
    if (i === 43 || i === 112) {
      shippingDays = 21.5;
    }

    // Customer rating inversely correlated with shipping days
    const rawRating = 4.9 - shippingDays * 0.14 + (rand() - 0.5) * 0.7;
    const customerRating =
      rand() < 0.13 ? '' : String(Math.min(5, Math.max(1, Math.round(rawRating * 10) / 10)));

    const revenue = units * unitPrice * (1 - discountNum / 100);
    const row = [
      orderId,
      date,
      region,
      channel,
      category,
      String(units),
      unitPrice.toFixed(2),
      discountPct,
      rand() < 0.04 ? '' : String(shippingDays),
      customerRating,
      revenue.toFixed(2),
      'USD',
    ];
    lines.push(row.join(','));
    // Add 3 intentional duplicate rows
    if (i === 25 || i === 89 || i === 142) {
      lines.push(row.join(','));
    }
  }
  return lines.join('\n');
}

function buildSaasMetricsCsv(): string {
  const rand = createSeededRandom(9081);
  const header = [
    'account_id',
    'signup_date',
    'plan_tier',
    'industry',
    'seats',
    'mrr_usd',
    'monthly_active_pct',
    'support_tickets_30d',
    'nps_score',
    'churned_90d',
  ];
  const tiers = ['Starter', 'Growth', 'Scale', 'Enterprise'];
  const industries = ['FinTech', 'Logistics', 'Healthcare', 'SaaS', 'Retail'];
  const tierSeatBase: Record<string, number> = {
    Starter: 5,
    Growth: 18,
    Scale: 48,
    Enterprise: 135,
  };
  const tierPricePerSeat: Record<string, number> = {
    Starter: 29,
    Growth: 42,
    Scale: 55,
    Enterprise: 68,
  };

  const lines: string[] = [header.join(',')];
  const startMs = Date.parse('2025-07-01');

  for (let i = 1; i <= 140; i++) {
    const accountId = `ACC-${String(400 + i)}`;
    const date = new Date(startMs + Math.floor(rand() * 480) * 86400000).toISOString().slice(0, 10);
    const tierRoll = rand();
    const tier =
      tierRoll < 0.35 ? 'Starter' : tierRoll < 0.68 ? 'Growth' : tierRoll < 0.9 ? 'Scale' : 'Enterprise';
    const industry = industries[Math.floor(rand() * industries.length)];
    let seats = Math.max(2, Math.round(tierSeatBase[tier] * (0.6 + rand() * 0.9)));
    if (i === 12 || i === 107) seats = 420; // High-seat outlier accounts

    const mrr = Math.round(seats * tierPricePerSeat[tier] * (0.9 + rand() * 0.22));
    const activePct = Math.min(100, Math.max(12, Math.round((38 + rand() * 58) * 10) / 10));
    const tickets = Math.max(0, Math.round(1.5 + (100 - activePct) * 0.08 + rand() * 5 + (i === 55 ? 28 : 0)));
    const npsRaw = Math.round(activePct * 0.85 - tickets * 3.1 + (rand() - 0.5) * 16);
    const nps = rand() < 0.16 ? '' : String(Math.max(-100, Math.min(100, npsRaw)));
    const churnProb = (100 - activePct) * 0.006 + tickets * 0.025 + (tier === 'Starter' ? 0.14 : 0);
    const churned = rand() < Math.min(0.85, churnProb) ? 'true' : 'false';

    lines.push(
      [
        accountId,
        date,
        tier,
        industry,
        String(seats),
        String(mrr),
        rand() < 0.05 ? '' : String(activePct),
        String(tickets),
        nps,
        churned,
      ].join(','),
    );
  }
  return lines.join('\n');
}

export const SAMPLE_DATASETS: SampleDatasetSpec[] = [
  {
    id: 'ecommerce_orders',
    title: 'E-Commerce Orders',
    filename: 'ecommerce_orders.csv',
    summary: '163 rows · 12 columns · missing ratings & discounts, duplicate rows, wholesale & delay outliers, constant currency column.',
    csv: buildEcommerceOrdersCsv(),
  },
  {
    id: 'saas_metrics',
    title: 'SaaS Account Retention',
    filename: 'saas_metrics_q4.csv',
    summary: '140 rows · 10 columns · MRR/seats correlation, missing NPS scores, support-ticket spikes, churn indicator.',
    csv: buildSaasMetricsCsv(),
  },
];
