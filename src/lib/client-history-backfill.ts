/**
 * Resumable history backfill for new clients.
 *
 * Collecting 53 weeks of Meta + Google Ads takes well over the 300 s limit of a
 * serverless function (Google rate limits alone add a minute every few weeks).
 * Doing it in one `waitUntil` therefore got cut off: new clients ended up with
 * monthly summaries but no weekly history, and year-over-year looked broken.
 *
 * Instead, progress is kept in a marker row (`settings`, key
 * `history_backfill:<clientId>`) and a cron (/api/automated/backfill-client-history)
 * continues in small batches until all weeks are collected.
 */

import { createClient } from '@supabase/supabase-js';
import logger from './logger';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export const BACKFILL_LAST_WEEK_OFFSET = 54;
export const BACKFILL_BATCH_WEEKS = 3;
const LOCK_KEY = 'history_backfill_lock';
const LOCK_TTL_MS = 290_000;
const MARKER_PREFIX = 'history_backfill:';

export interface BackfillMarker {
  /** Next week offset to collect (0 = current week). */
  next: number;
  done: boolean;
  startedAt: string;
  updatedAt: string;
}

function markerKey(clientId: string): string {
  return `${MARKER_PREFIX}${clientId}`;
}

function parseMarker(raw: unknown): BackfillMarker | null {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (v && typeof v === 'object' && typeof (v as any).next === 'number') {
      return v as BackfillMarker;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function writeMarker(clientId: string, marker: BackfillMarker): Promise<void> {
  const { error } = await supabase.from('settings').upsert(
    {
      key: markerKey(clientId),
      value: JSON.stringify(marker),
      description: 'Progress of the automatic weekly history backfill for a new client',
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'key' }
  );
  if (error) {
    logger.error(`❌ [backfill] Could not save marker for ${clientId}: ${error.message}`);
  }
}

/** Queue a client for history backfill (idempotent: an existing marker is kept). */
export async function queueHistoryBackfill(clientId: string): Promise<void> {
  const { data } = await supabase.from('settings').select('value').eq('key', markerKey(clientId)).maybeSingle();
  if (parseMarker(data?.value)) return;
  const now = new Date().toISOString();
  await writeMarker(clientId, { next: 0, done: false, startedAt: now, updatedAt: now });
  logger.info(`📥 [backfill] Queued weekly history backfill for ${clientId}`);
}

/**
 * Clients that have a platform configured but not a single weekly summary and
 * no marker yet (e.g. created before this mechanism existed, or the create-time
 * job died) get queued automatically.
 */
export async function discoverClientsNeedingBackfill(): Promise<number> {
  const { data: clients } = await supabase
    .from('clients')
    .select('id, ad_account_id, meta_access_token, system_user_token, google_ads_customer_id, api_status')
    .eq('api_status', 'valid');

  let queued = 0;
  for (const c of clients || []) {
    const hasPlatform =
      !!(c.ad_account_id && (c.system_user_token || c.meta_access_token)) || !!c.google_ads_customer_id;
    if (!hasPlatform) continue;

    const { data: existing } = await supabase.from('settings').select('key').eq('key', markerKey(c.id)).maybeSingle();
    if (existing) continue;

    const { count } = await supabase
      .from('campaign_summaries')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', c.id)
      .eq('summary_type', 'weekly');
    if ((count ?? 0) === 0) {
      await queueHistoryBackfill(c.id);
      queued++;
    }
  }
  return queued;
}

export interface BackfillRunResult {
  queued: number;
  batches: Array<{ client: string; weeks: string; done: boolean }>;
  errors: string[];
  remaining: number;
}

/** Process pending markers until the time budget runs out. */
export async function runHistoryBackfill(budgetMs = 230_000): Promise<BackfillRunResult> {
  const started = Date.now();
  const result: BackfillRunResult = { queued: 0, batches: [], errors: [], remaining: 0 };

  // Overlapping runs would fight over the same API quotas: skip while another is fresh.
  const { data: lock } = await supabase.from('settings').select('value').eq('key', LOCK_KEY).maybeSingle();
  if (lock?.value && Date.now() - Number(lock.value) < LOCK_TTL_MS) {
    result.errors.push('skipped: another backfill run is in progress');
    return result;
  }
  await supabase.from('settings').upsert(
    { key: LOCK_KEY, value: String(Date.now()), description: 'Lock for the history backfill cron', updated_at: new Date().toISOString() },
    { onConflict: 'key' }
  );

  result.queued = await discoverClientsNeedingBackfill();

  const { data: rows } = await supabase
    .from('settings')
    .select('key, value')
    .like('key', `${MARKER_PREFIX}%`);

  const pending = (rows || [])
    .map((r) => ({ clientId: r.key.slice(MARKER_PREFIX.length), marker: parseMarker(r.value) }))
    .filter((r): r is { clientId: string; marker: BackfillMarker } => !!r.marker && !r.marker.done)
    .sort((a, b) => a.marker.startedAt.localeCompare(b.marker.startedAt));

  const { BackgroundDataCollector } = await import('./background-data-collector');
  const collector = BackgroundDataCollector.getInstance();

  for (const item of pending) {
    let marker = item.marker;
    const { data: client } = await supabase.from('clients').select('*').eq('id', item.clientId).maybeSingle();
    if (!client) {
      await writeMarker(item.clientId, { ...marker, done: true, updatedAt: new Date().toISOString() });
      continue;
    }

    // A batch of Google weeks can take a few minutes: only start one with time left.
    while (!marker.done && Date.now() - started < budgetMs - 120_000) {
      const start = marker.next;
      const end = Math.min(start + BACKFILL_BATCH_WEEKS - 1, BACKFILL_LAST_WEEK_OFFSET);
      try {
        await collector.collectWeekRangeForClient(client as any, start, end);
        marker = {
          ...marker,
          next: end + 1,
          done: end >= BACKFILL_LAST_WEEK_OFFSET,
          updatedAt: new Date().toISOString(),
        };
        await writeMarker(item.clientId, marker);
        // Keep the lock fresh so a long (manual) run is not overlapped by the cron.
        await supabase.from('settings').upsert(
          { key: LOCK_KEY, value: String(Date.now()), description: 'Lock for the history backfill cron', updated_at: new Date().toISOString() },
          { onConflict: 'key' }
        );
        result.batches.push({ client: client.name, weeks: `${start}-${end}`, done: marker.done });
      } catch (e: any) {
        result.errors.push(`${client.name} weeks ${start}-${end}: ${e?.message || e}`);
        break; // retry the same slice on the next run
      }
    }
    if (Date.now() - started >= budgetMs - 120_000) break;
  }

  const { data: after } = await supabase.from('settings').select('value').like('key', `${MARKER_PREFIX}%`);
  result.remaining = (after || []).filter((r) => {
    const m = parseMarker(r.value);
    return m && !m.done;
  }).length;
  await supabase.from('settings').upsert(
    { key: LOCK_KEY, value: '0', description: 'Lock for the history backfill cron', updated_at: new Date().toISOString() },
    { onConflict: 'key' }
  );

  if (result.remaining === 0) {
    try {
      await notifyBackfillFinished();
    } catch (e: any) {
      result.errors.push(`notify failed: ${e?.message || e}`);
    }
  }
  return result;
}

const NOTIFIED_KEY = 'history_backfill_notified';

/**
 * Mails the admin once the queue is empty, listing the clients that finished
 * since the previous notification. Does nothing when no client finished since.
 */
async function notifyBackfillFinished(): Promise<void> {
  const { data: last } = await supabase.from('settings').select('value').eq('key', NOTIFIED_KEY).maybeSingle();
  const since = last?.value || '1970-01-01T00:00:00.000Z';

  const { data: rows } = await supabase.from('settings').select('key, value').like('key', `${MARKER_PREFIX}%`);
  const finished = (rows || [])
    .map((r) => ({ clientId: r.key.slice(MARKER_PREFIX.length), marker: parseMarker(r.value) }))
    .filter((r) => r.marker?.done && r.marker.updatedAt > since);
  if (finished.length === 0) return;

  const { data: clients } = await supabase.from('clients').select('id, name').in('id', finished.map((f) => f.clientId));
  const names = new Map((clients || []).map((c) => [c.id, c.name as string]));

  const lines: string[] = [];
  for (const f of finished) {
    const { data: weekly } = await supabase
      .from('campaign_summaries')
      .select('platform')
      .eq('client_id', f.clientId)
      .eq('summary_type', 'weekly');
    const meta = (weekly || []).filter((w) => w.platform === 'meta').length;
    const google = (weekly || []).filter((w) => w.platform === 'google').length;
    lines.push(`${names.get(f.clientId) || f.clientId}: Meta ${meta} tyg., Google ${google} tyg.`);
  }

  const { default: FlexibleEmailService } = await import('./flexible-email');
  const { EMAIL_CONFIG } = await import('./email-config');
  const to = EMAIL_CONFIG.ADMIN_PREVIEW_CC;
  const body = `Zbieranie historii tygodniowej zakończone dla ${finished.length} klientów:\n\n${lines.join('\n')}\n\nKolejka jest pusta.`;
  const html = `<p>Zbieranie historii tygodniowej zakończone dla <b>${finished.length}</b> klientów:</p><ul>${lines
    .map((l) => `<li>${l}</li>`)
    .join('')}</ul><p>Kolejka jest pusta.</p>`;

  const res = await FlexibleEmailService.getInstance().sendEmail({
    to,
    subject: `Historia klientów zebrana (${finished.length})`,
    html,
    text: body,
  });
  if (!res.success) throw new Error(res.error || 'email not sent');

  await supabase.from('settings').upsert(
    { key: NOTIFIED_KEY, value: new Date().toISOString(), description: 'Last history backfill completion mail', updated_at: new Date().toISOString() },
    { onConflict: 'key' }
  );
}
