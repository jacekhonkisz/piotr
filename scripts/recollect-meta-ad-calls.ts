/**
 * Correct stored Meta `ad_calls` after the parser fix (ad_calls = placed calls only).
 *
 * The old parser fell back to `click_to_call_call_confirm` when a period had no
 * `click_to_call_native_call_placed`, so it could only turn a true 0 into the number of
 * call confirmations. For every stored row with ad_calls > 0 this script reads the
 * account's placed calls for the same period from the API:
 * - placed == stored  -> ok, untouched
 * - placed == 0       -> inflated by the old fallback: set ad_calls = 0 (row + campaign_data)
 * - anything else     -> reported, never written (needs a look)
 * API errors are reported as "unverified" and never written.
 *
 * Dry run:  npx tsx scripts/recollect-meta-ad-calls.ts "Client A" "Client B"
 * Apply:    npx tsx scripts/recollect-meta-ad-calls.ts --apply "Client A" ...
 * No names = check every client (still dry run unless --apply).
 */
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { META_GRAPH_BASE_URL } from '../src/lib/meta-graph-version';
import { META_AD_CALLS_ACTION_TYPE } from '../src/lib/meta-actions-parser';

dotenv.config({ path: '.env.local' });
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const NAMES = args.filter((a) => a !== '--apply');
const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function periodEnd(type: string, start: string): string {
  if (type === 'weekly') return addDays(start, 6);
  if (type === 'monthly') {
    const d = new Date(`${start}T00:00:00Z`);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  }
  return start; // daily
}

async function placedCalls(token: string, account: string, since: string, until: string): Promise<number> {
  const tr = encodeURIComponent(JSON.stringify({ since, until }));
  for (let attempt = 0; attempt < 3; attempt++) {
    const j: any = await fetch(
      `${META_GRAPH_BASE_URL}/act_${account}/insights?level=account&time_range=${tr}&fields=actions&use_unified_attribution_setting=true&access_token=${token}`
    ).then((r) => r.json());
    if (!j.error) {
      const a = (j.data?.[0]?.actions || []).find((x: any) => x.action_type === META_AD_CALLS_ACTION_TYPE);
      return Number(a?.value || 0);
    }
    if (attempt < 2) await sleep(15000 * (attempt + 1));
    else throw new Error(j.error.message);
  }
  throw new Error('unreachable');
}

async function main() {
  let q = supabase.from('clients').select('id,name,ad_account_id,system_user_token,meta_access_token').not('ad_account_id', 'is', null);
  const { data: clients, error } = await q;
  if (error) throw error;
  const targets = NAMES.length ? clients!.filter((c) => NAMES.includes(c.name)) : clients!;
  const missing = NAMES.filter((n) => !targets.some((c) => c.name === n));
  if (missing.length) throw new Error(`Unknown client names: ${missing.join(', ')}`);
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} for ${targets.length} client(s)\n`);

  const report = { ok: 0, fixed: 0, toFix: 0, other: [] as string[], unverified: [] as string[] };
  for (const c of targets) {
    const token = c.system_user_token || c.meta_access_token;
    const account = String(c.ad_account_id).replace(/^act_/, '');
    if (!token) { report.unverified.push(`${c.name}: no token`); continue; }

    const { data: summaries } = await supabase.from('campaign_summaries')
      .select('id,summary_type,summary_date,ad_calls,campaign_data')
      .eq('client_id', c.id).eq('platform', 'meta').gt('ad_calls', 0).order('summary_date');
    const { data: daily } = await supabase.from('daily_kpi_data')
      .select('id,date,ad_calls').eq('client_id', c.id).eq('platform', 'meta').gt('ad_calls', 0).order('date');

    const rows = [
      ...(summaries || []).map((r: any) => ({ table: 'campaign_summaries', id: r.id, type: r.summary_type, start: r.summary_date, stored: r.ad_calls, campaign_data: r.campaign_data })),
      ...(daily || []).map((r: any) => ({ table: 'daily_kpi_data', id: r.id, type: 'daily', start: r.date, stored: r.ad_calls, campaign_data: undefined })),
    ];
    console.log(`${c.name}: ${rows.length} row(s) with ad_calls > 0`);

    for (const r of rows) {
      const end = periodEnd(r.type, r.start);
      const label = `${c.name} | ${r.table} ${r.type} ${r.start}..${end} stored=${r.stored}`;
      let live: number;
      try { live = await placedCalls(token, account, r.start, end); }
      catch (e: any) { report.unverified.push(`${label}: ${e.message}`); continue; }
      await sleep(250);

      if (live === r.stored) { report.ok++; continue; }
      if (live !== 0) { report.other.push(`${label} live_placed=${live}`); continue; }

      console.log(`  fix: ${label} -> 0`);
      report.toFix++;
      if (!APPLY) continue;
      const update: Record<string, unknown> = { ad_calls: 0 };
      if (r.table === 'campaign_summaries' && Array.isArray(r.campaign_data)) {
        update.campaign_data = r.campaign_data.map((cp: any) => (cp && 'ad_calls' in cp ? { ...cp, ad_calls: 0 } : cp));
      }
      const { error: upErr } = await supabase.from(r.table).update(update).eq('id', r.id).eq('ad_calls', r.stored);
      if (upErr) report.unverified.push(`${label}: write failed ${upErr.message}`);
      else report.fixed++;
    }
  }

  console.log('\nSUMMARY', JSON.stringify({ ok: report.ok, toFix: report.toFix, fixed: report.fixed }));
  if (report.other.length) console.log('Mismatch, not written (needs a look):\n  ' + report.other.join('\n  '));
  if (report.unverified.length) console.log('Unverified (API/write error):\n  ' + report.unverified.join('\n  '));
}
main().catch((e) => { console.error(e); process.exit(1); });
