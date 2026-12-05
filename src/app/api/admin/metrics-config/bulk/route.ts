import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import type { MetricConfigItem } from '../../../../../lib/default-metrics-config';
import { buildBulkMetricsConfigRows } from '../../../../../lib/metrics-config-bulk';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

async function verifyAdmin(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.replace('Bearer ', '');
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return null;

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .single();

  if (profile?.role !== 'admin') return null;
  return user;
}

export async function POST(request: NextRequest) {
  try {
    const user = await verifyAdmin(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    // Platform toggles (metaEnabled/googleEnabled) in the body are ignored on
    // purpose: see buildBulkMetricsConfigRows.
    const { metaMetrics, googleMetrics } = body as {
      metaMetrics?: MetricConfigItem[];
      googleMetrics?: MetricConfigItem[];
    };

    const { data: clients, error: clientsError } = await supabase
      .from('clients')
      .select('id')
      .eq('admin_id', user.id);

    if (clientsError || !clients?.length) {
      return NextResponse.json({ error: 'No clients found' }, { status: 404 });
    }

    const rows = buildBulkMetricsConfigRows(
      clients.map((c) => c.id),
      { metaMetrics, googleMetrics }
    );

    const { error: upsertError } = await supabase
      .from('client_dashboard_config')
      .upsert(rows, { onConflict: 'client_id' });

    if (upsertError) {
      console.error('Bulk upsert error:', upsertError);
      return NextResponse.json({ error: 'Failed to save configs' }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      updatedCount: clients.length,
    });
  } catch (err) {
    console.error('POST /api/admin/metrics-config/bulk error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
