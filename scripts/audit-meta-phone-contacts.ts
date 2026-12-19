/**
 * Audit Meta phone-contact metrics (click_to_call = pixel phone clicks, ad_calls = call-ad calls)
 * for one client/period: dumps every phone-related action_type from actions[] and conversions[],
 * across API versions and attribution settings, and compares with stored data.
 * Run: npx tsx scripts/audit-meta-phone-contacts.ts "<client name fragment>" 2026-12-07 2026-12-13
 */
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { enhanceCampaignsWithConversions, aggregateConversionMetrics } from '../src/lib/meta-actions-parser';
import { loadClientConversionMappings } from '../src/lib/client-conversion-mappings-server';

dotenv.config({ path: '.env.local' });
const [NAME = 'Belmonte', START = '2026-12-07', END = '2026-12-13'] = process.argv.slice(2);
const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
const PHONE = /call|phone|telefon/i;

async function graph(version: string, token: string, path: string) {
  const res = await fetch(`https://graph.facebook.com/${version}/${path}&access_token=${token}`);
  const json: any = await res.json();
  json.__servedVersion = res.headers.get('facebook-api-version');
  return json;
}
const tr = encodeURIComponent(JSON.stringify({ since: START, until: END }));
const phoneOnly = (arr: any[] = []) =>
  (arr || []).filter((a) => PHONE.test(a.action_type) && !/_add_20_s_calls$/.test(a.action_type)).map((a) => `${a.action_type}=${a.value}`);

async function main() {
  const { data: clients } = await supabase.from('clients')
    .select('id,name,ad_account_id,meta_access_token,system_user_token').ilike('name', `%${NAME}%`);
  const c = clients![0];
  const token = c.system_user_token || c.meta_access_token;
  const acct = String(c.ad_account_id).replace(/^act_/, '');
  console.log('Client:', c.name, acct);

  const acc = await graph('v18.0', token, `act_${acct}?fields=name,attribution_spec,default_dsa_payor`);
  console.log('Account info (v18):', JSON.stringify(acc));

  for (const version of ['v18.0', 'v25.0', 'v26.0', 'v27.0']) {
    for (const attr of ['use_unified_attribution_setting=true', 'action_attribution_windows=["7d_click","1d_view"]', 'action_attribution_windows=["7d_click"]']) {
      const j = await graph(version, token,
        `act_${acct}/insights?level=account&time_range=${tr}&fields=actions,conversions&${attr}`);
      if (j.error) { console.log(version, attr, 'ERROR', j.error.message); continue; }
      const d = j.data?.[0] || {};
      console.log(`\n[${version} served as ${j.__servedVersion}] ${attr}\n  actions:`, phoneOnly(d.actions), '\n  conversions:', phoneOnly(d.conversions));
    }
  }

  // campaign level exactly like production (v18, unified attribution)
  const j = await graph('v18.0', token,
    `act_${acct}/insights?level=campaign&time_range=${tr}&fields=campaign_id,campaign_name,spend,conversions,actions,action_values&limit=500&use_unified_attribution_setting=true`);
  if (j.error) console.log("CAMPAIGN QUERY ERROR:", j.error.message);
  const campaigns = j.data || [];
  console.log('\nCampaign-level (production query):');
  for (const cp of campaigns) console.log(' ', cp.campaign_name, '| actions:', phoneOnly(cp.actions), '| conversions:', phoneOnly(cp.conversions));
  const mappings = await loadClientConversionMappings(c.id).catch(() => undefined);
  console.log('Mappings meta:', JSON.stringify((mappings as any)?.meta || null));
  const agg = aggregateConversionMetrics(enhanceCampaignsWithConversions(campaigns, mappings as any));
  console.log('Parser result: click_to_call =', agg.click_to_call, ', ad_calls =', agg.ad_calls);

  const { data: weekly } = await supabase.from('campaign_summaries')
    .select('summary_type,summary_date,platform,click_to_call,ad_calls,email_contacts,data_source,last_updated')
    .eq('client_id', c.id).gte('summary_date', START).lte('summary_date', END);
  console.log('\nStored campaign_summaries:', weekly);
  const { data: daily } = await supabase.from('daily_kpi_data')
    .select('date,platform,click_to_call,ad_calls,data_source')
    .eq('client_id', c.id).gte('date', START).lte('date', END).order('date');
  console.log('Stored daily_kpi_data:', daily);
}
main().catch((e) => { console.error(e); process.exit(1); });
