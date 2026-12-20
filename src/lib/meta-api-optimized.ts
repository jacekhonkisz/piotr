/**
 * Optimized Meta API Service with Memory Management
 * Fixes memory leaks and implements proper cache cleanup
 */

import logger from './logger';
import { META_GRAPH_BASE_URL } from './meta-graph-version';

interface MetaAPIResponse {
  data?: any[];
  error?: {
    message: string;
    type: string;
    /** Meta Graph error code when the body has one, otherwise the HTTP status (0 = network, 408 = timeout). */
    code: number;
    http_status?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
  paging?: {
    cursors?: {
      before?: string;
      after?: string;
    };
    next?: string;
    previous?: string;
  };
}

/**
 * Typed error thrown by core Meta insights calls (campaign insights) so callers
 * can tell "the API failed" apart from "the API returned no rows". Callers must
 * never treat this as an empty result and write zeros over stored data.
 */
export class MetaApiError extends Error {
  /** Meta Graph error code when present (e.g. 17 = user rate limit), otherwise the HTTP status (0 = network). */
  readonly code: number;
  readonly httpStatus?: number;
  readonly type?: string;
  readonly subcode?: number;
  readonly fbtraceId?: string;
  /** True when some pages were fetched but pagination did not complete. */
  readonly partial: boolean;

  constructor(
    message: string,
    opts: { code: number; httpStatus?: number; type?: string; subcode?: number; fbtraceId?: string; partial?: boolean }
  ) {
    super(message);
    this.name = 'MetaApiError';
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.type = opts.type;
    this.subcode = opts.subcode;
    this.fbtraceId = opts.fbtraceId;
    this.partial = opts.partial ?? false;
  }

  get isRateLimit(): boolean {
    return META_RATE_LIMIT_CODES.has(this.code) || this.httpStatus === 429;
  }
}

/** Meta Graph API throttling codes: 4 app, 17 user, 32 page, 613 calls-per-time, 80004 ads insights. */
const META_RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80004]);
const MAX_REQUEST_ATTEMPTS = 3;

function isRetryableMetaError(error: NonNullable<MetaAPIResponse['error']>): boolean {
  if (META_RATE_LIMIT_CODES.has(error.code)) return true;
  const status = error.http_status;
  return status === 429 || (typeof status === 'number' && status >= 500);
}

function toMetaApiError(error: NonNullable<MetaAPIResponse['error']>, partial = false): MetaApiError {
  return new MetaApiError(`Meta API error (${error.code}): ${error.message}`, {
    code: error.code,
    httpStatus: error.http_status,
    type: error.type,
    subcode: error.error_subcode,
    fbtraceId: error.fbtrace_id,
    partial,
  });
}

interface CacheEntry {
  data: any;
  timestamp: number;
  hits: number;
  size: number; // Track memory usage
}

interface LongLivedTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

interface TokenInfo {
  app_id: string;
  type: string;
  application: string;
  data_access_expires_at: number;
  expires_at: number;
  is_valid: boolean;
  scopes: string[];
  user_id: string;
}

/**
 * Memory-Managed Cache with automatic cleanup and size limits
 */
class MemoryManagedCache {
  private cache = new Map<string, CacheEntry>();
  private readonly maxSize: number;
  private readonly maxMemoryMB: number;
  private readonly cacheDuration: number;
  private cleanupInterval: NodeJS.Timeout;
  private currentMemoryUsage = 0;

  constructor(
    maxSize = 1000,
    maxMemoryMB = 50,
    cacheDurationMs = 5 * 60 * 1000 // 5 minutes
  ) {
    this.maxSize = maxSize;
    this.maxMemoryMB = maxMemoryMB;
    this.cacheDuration = cacheDurationMs;

    // Auto-cleanup every 2 minutes
    this.cleanupInterval = setInterval(() => {
      this.performCleanup();
    }, 2 * 60 * 1000);

    // Don't keep a serverless/Node process alive just for the cleanup timer.
    // (No process signal handlers here: a library must never call process.exit.)
    if (typeof this.cleanupInterval.unref === 'function') {
      this.cleanupInterval.unref();
    }
  }

  private calculateSize(data: any): number {
    // Rough estimate of memory usage in bytes
    const jsonString = JSON.stringify(data);
    return jsonString.length * 2; // UTF-16 encoding
  }

  get(key: string): any | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;

    const now = Date.now();
    if (now - entry.timestamp > this.cacheDuration) {
      this.delete(key);
      return undefined;
    }

    // Update hit count for LRU
    entry.hits++;
    return entry.data;
  }

  set(key: string, data: any): boolean {
    const size = this.calculateSize(data);
    const sizeMB = size / (1024 * 1024);

    // Check if single entry exceeds memory limit
    if (sizeMB > this.maxMemoryMB * 0.5) {
      logger.warn(`Meta API cache: Entry too large (${sizeMB.toFixed(2)}MB), skipping cache`);
      return false;
    }

    // Ensure we have space
    this.ensureSpace(size);

    // Remove existing entry if updating
    if (this.cache.has(key)) {
      this.delete(key);
    }

    // Add new entry
    this.cache.set(key, {
      data,
      timestamp: Date.now(),
      hits: 1,
      size
    });

    this.currentMemoryUsage += size;
    
    logger.debug(`Meta API cache: Added entry ${key} (${(size / 1024).toFixed(2)}KB)`);
    return true;
  }

  private delete(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return false;

    this.currentMemoryUsage -= entry.size;
    this.cache.delete(key);
    return true;
  }

  private ensureSpace(newEntrySize: number): void {
    const maxMemoryBytes = this.maxMemoryMB * 1024 * 1024;
    
    // Clean up expired entries first
    this.cleanupExpired();

    // If still over limit, remove least used entries
    while (
      (this.currentMemoryUsage + newEntrySize > maxMemoryBytes || 
       this.cache.size >= this.maxSize) &&
      this.cache.size > 0
    ) {
      this.evictLeastUsed();
    }
  }

  private evictLeastUsed(): void {
    let leastUsedKey = '';
    let leastHits = Infinity;
    let oldestTime = Infinity;

    for (const [key, entry] of this.cache.entries()) {
      if (entry.hits < leastHits || (entry.hits === leastHits && entry.timestamp < oldestTime)) {
        leastUsedKey = key;
        leastHits = entry.hits;
        oldestTime = entry.timestamp;
      }
    }

    if (leastUsedKey) {
      logger.debug(`Meta API cache: Evicting least used entry ${leastUsedKey}`);
      this.delete(leastUsedKey);
    }
  }

  private cleanupExpired(): void {
    const now = Date.now();
    const keysToDelete: string[] = [];

    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.timestamp > this.cacheDuration) {
        keysToDelete.push(key);
      }
    }

    keysToDelete.forEach(key => this.delete(key));
    
    if (keysToDelete.length > 0) {
      logger.info(`Meta API cache: Cleaned up ${keysToDelete.length} expired entries`);
    }
  }

  private performCleanup(): void {
    const beforeSize = this.cache.size;
    const beforeMemory = this.currentMemoryUsage;

    this.cleanupExpired();

    // Force cleanup if memory usage is too high
    const maxMemoryBytes = this.maxMemoryMB * 1024 * 1024;
    if (this.currentMemoryUsage > maxMemoryBytes * 0.8) {
      logger.warn('Meta API cache: High memory usage, forcing cleanup');
      
      while (this.currentMemoryUsage > maxMemoryBytes * 0.6 && this.cache.size > 0) {
        this.evictLeastUsed();
      }
    }

    const afterSize = this.cache.size;
    const afterMemory = this.currentMemoryUsage;

    if (beforeSize !== afterSize) {
      logger.info(`Meta API cache: Cleanup completed`, {
        entriesRemoved: beforeSize - afterSize,
        memoryFreed: `${((beforeMemory - afterMemory) / 1024 / 1024).toFixed(2)}MB`,
        currentEntries: afterSize,
        currentMemory: `${(afterMemory / 1024 / 1024).toFixed(2)}MB`
      });
    }
  }

  clear(): void {
    this.cache.clear();
    this.currentMemoryUsage = 0;
    logger.info('Meta API cache: Cleared all entries');
  }

  getStats() {
    const memoryMB = this.currentMemoryUsage / 1024 / 1024;
    const entries = Array.from(this.cache.values());
    const totalHits = entries.reduce((sum, entry) => sum + entry.hits, 0);
    
    return {
      entries: this.cache.size,
      maxEntries: this.maxSize,
      memoryUsageMB: parseFloat(memoryMB.toFixed(2)),
      maxMemoryMB: this.maxMemoryMB,
      memoryUtilization: parseFloat((memoryMB / this.maxMemoryMB * 100).toFixed(1)),
      totalHits,
      averageHits: entries.length > 0 ? parseFloat((totalHits / entries.length).toFixed(1)) : 0,
      oldestEntry: entries.length > 0 ? Math.min(...entries.map(e => e.timestamp)) : null
    };
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    this.clear();
    logger.info('Meta API cache: Destroyed');
  }
}

// Global optimized cache instance
const optimizedApiCache = new MemoryManagedCache(
  1000,  // Max 1000 entries
  50,    // Max 50MB memory
  5 * 60 * 1000 // 5 minute cache duration
);

/**
 * Optimized Meta API Service with memory management
 */
export class MetaAPIServiceOptimized {
  private accessToken: string;
  private baseUrl = META_GRAPH_BASE_URL;
  private requestTimeout = 30000; // 30 seconds

  constructor(accessToken: string) {
    this.accessToken = accessToken;
  }

  private getCacheKey(endpoint: string, params?: string): string {
    // Include token hash for cache isolation between different tokens
    const tokenHash = this.hashToken(this.accessToken);
    return `${tokenHash}_${endpoint}_${params || ''}`;
  }

  private hashToken(token: string): string {
    // Simple hash for cache key (not cryptographic)
    let hash = 0;
    for (let i = 0; i < token.length; i++) {
      const char = token.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash).toString(36);
  }

  private getCachedResponse(cacheKey: string): any | undefined {
    return optimizedApiCache.get(cacheKey);
  }

  private setCachedResponse(cacheKey: string, data: any): void {
    optimizedApiCache.set(cacheKey, data);
  }

  /**
   * Fetch all pages of an insights endpoint (Graph API default limit would truncate campaigns).
   * Follows `paging.next` until exhausted. Same auth as makeRequest.
   */
  private async fetchAllInsightsPages(firstUrl: string): Promise<MetaAPIResponse & { partial?: boolean }> {
    const merged: any[] = [];
    let url: string | undefined = firstUrl;
    let page = 0;
    const maxPages = 100; // safety: 100 × 500 = 50k campaigns

    while (url && page < maxPages) {
      const response = await this.makeRequest(url);
      page++;

      if (response.error) {
        if (page === 1) {
          return response;
        }
        // A partial result is NOT a success: returning only the first pages would
        // under-report spend/conversions and get cached as if it were complete.
        logger.error('Meta API: Insights pagination failed after partial fetch; discarding partial rows', {
          page,
          rowsDiscarded: merged.length,
          error: response.error
        });
        return { error: response.error, partial: true };
      }

      const chunk = response.data || [];
      merged.push(...chunk);

      const next = response.paging?.next;
      if (!next || chunk.length === 0) {
        return { data: merged, paging: response.paging };
      }
      url = next;
    }

    logger.error(`Meta API: Insights pagination stopped at ${maxPages} pages (${merged.length} rows) - result incomplete`);
    return {
      error: {
        message: `Insights pagination exceeded ${maxPages} pages; result incomplete`,
        type: 'pagination_limit',
        code: 0
      },
      partial: true
    };
  }

  /**
   * Make API request with timeout, error handling and bounded retry with backoff
   * for Meta throttling codes (4, 17, 32, 613, 80004) and HTTP 429/5xx.
   * Never throws: errors come back as `{ error }`.
   */
  private async makeRequest(url: string, options: RequestInit = {}): Promise<MetaAPIResponse> {
    let lastResponse: MetaAPIResponse = { error: { message: 'No attempt made', type: 'unknown', code: 0 } };

    for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt++) {
      lastResponse = await this.makeSingleRequest(url, options);
      const error = lastResponse.error;
      if (!error || !isRetryableMetaError(error) || attempt === MAX_REQUEST_ATTEMPTS) {
        return lastResponse;
      }

      // Exponential backoff with jitter: ~1s, ~2s (bounded so serverless budgets hold).
      const delayMs = Math.min(1000 * 2 ** (attempt - 1), 4000) + Math.floor(Math.random() * 250);
      logger.warn(`Meta API: retryable error (code ${error.code}, http ${error.http_status ?? 'n/a'}); retrying in ${delayMs}ms`, {
        attempt,
        maxAttempts: MAX_REQUEST_ATTEMPTS,
        message: error.message
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    return lastResponse;
  }

  private async makeSingleRequest(url: string, options: RequestInit = {}): Promise<MetaAPIResponse> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.requestTimeout);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Content-Type': 'application/json',
          ...options.headers
        }
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return {
          error: {
            message: errorData.error?.message || `HTTP ${response.status}`,
            type: errorData.error?.type || 'http_error',
            code: typeof errorData.error?.code === 'number' ? errorData.error.code : response.status,
            http_status: response.status,
            error_subcode: errorData.error?.error_subcode,
            fbtrace_id: errorData.error?.fbtrace_id
          }
        };
      }

      const body = await response.json();
      if (body && body.error) {
        return {
          error: {
            message: body.error.message || 'Unknown Meta API error',
            type: body.error.type || 'api_error',
            code: typeof body.error.code === 'number' ? body.error.code : response.status,
            http_status: response.status,
            error_subcode: body.error.error_subcode,
            fbtrace_id: body.error.fbtrace_id
          }
        };
      }
      return body;

    } catch (error) {
      clearTimeout(timeoutId);
      
      if (error instanceof Error && error.name === 'AbortError') {
        return {
          error: {
            message: 'Request timeout',
            type: 'timeout_error',
            code: 408
          }
        };
      }

      return {
        error: {
          message: error instanceof Error ? error.message : 'Unknown error',
          type: 'network_error',
          code: 0
        }
      };
    }
  }

  /**
   * Get token info for debugging
   */
  async getTokenInfo(): Promise<{
    success: boolean;
    info?: TokenInfo;
    error?: string;
    expiresAt?: Date | null;
    isLongLived: boolean;
  }> {
    const cacheKey = this.getCacheKey('debug_token', 'token_info');

    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const response = await fetch(
        `${this.baseUrl}/debug_token?input_token=${this.accessToken}&access_token=${this.accessToken}`
      );
      const data = await response.json();

      if (data.error) {
        return { success: false, error: data.error.message, isLongLived: false };
      }

      const tokenInfo: TokenInfo = data.data;

      // expires_at === 0 means the token never expires (long-lived / system user)
      const isLongLived = tokenInfo.expires_at === 0;
      const expiresAt = isLongLived ? null : new Date(tokenInfo.expires_at * 1000);

      const result = { success: true, info: tokenInfo, expiresAt, isLongLived };
      this.setCachedResponse(cacheKey, result);
      return result;
    } catch (error) {
      return {
        success: false,
        error: `Token info error: ${error instanceof Error ? error.message : 'Unknown error'}`,
        isLongLived: false
      };
    }
  }

  /**
   * Get monthly campaign insights (convenience method)
   */
  async getMonthlyCampaignInsights(adAccountId: string, year: number, month: number): Promise<any[]> {
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    
    logger.info(`Meta API: Fetching monthly insights for ${year}-${String(month).padStart(2, '0')}`);
    return this.getCampaignInsights(adAccountId, startDate, endDate, 0);
  }

  /**
   * Get monthly report (alias for getCampaignInsights for date range)
   * Used by standardized-data-fetcher for consistency
   */
  async getMonthlyReport(adAccountId: string, dateStart: string, dateEnd: string): Promise<any[]> {
    logger.info(`Meta API: Fetching monthly report for ${dateStart} to ${dateEnd}`);
    return this.getCampaignInsights(adAccountId, dateStart, dateEnd, 0);
  }

  /**
   * Get campaigns with optimized caching
   */
  async getCampaigns(adAccountId: string, dateRange?: { start: string; end: string }): Promise<any[]> {
    const endpoint = `act_${adAccountId}/campaigns`;
    
    // Use default date range if not provided (last 30 days)
    const now = new Date();
    const defaultStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const defaultEnd = now.toISOString().split('T')[0];
    const start = dateRange?.start || defaultStart;
    const end = dateRange?.end || defaultEnd;
    
    const params = `since=${start}&until=${end}`;
    const cacheKey = this.getCacheKey(endpoint, params);

    // Check cache first
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for campaigns');
      return cached;
    }

    logger.info('Meta API: Fetching campaigns from API');
    
    const url = `${this.baseUrl}/${endpoint}?${params}&fields=id,name,status,created_time,updated_time&access_token=${this.accessToken}`;
    const response = await this.makeRequest(url);

    if (response.error) {
      logger.error('Meta API: Campaigns fetch failed:', response.error);
      return [];
    }

    const campaigns = response.data || [];
    this.setCachedResponse(cacheKey, campaigns);
    
    logger.info(`Meta API: Fetched ${campaigns.length} campaigns`);
    return campaigns;
  }

  /**
   * Get account-level insights with overall summary metrics
   * Returns overall CTR/CPC directly from API instead of recalculating
   */
  async getAccountInsights(adAccountId: string, dateStart: string, dateEnd: string): Promise<any | null> {
    const endpoint = `act_${adAccountId}/insights`;
    // ✅ Fetch account-level insights to get overall CTR/CPC directly from API
    const params = `level=account&time_range={"since":"${dateStart}","until":"${dateEnd}"}&fields=spend,impressions,clicks,inline_link_clicks,ctr,inline_link_click_ctr,cpc,cost_per_inline_link_click,cpm,cpp,reach,frequency,conversions`;
    const cacheKey = this.getCacheKey(endpoint, params);

    // Check cache first
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for account insights');
      return cached;
    }

    logger.info(`Meta API: Fetching account-level insights from API for ${dateStart} to ${dateEnd}`);
    
    const url = `${this.baseUrl}/${endpoint}?${params}&access_token=${this.accessToken}`;
    const response = await this.makeRequest(url);

    if (response.error) {
      logger.warn('Meta API: Account insights fetch failed (may not be supported), will use campaign aggregation:', response.error);
      return null;
    }

    const insights = response.data?.[0] || null;
    if (insights) {
      this.setCachedResponse(cacheKey, insights);
      logger.info('Meta API: Fetched account-level insights with overall CTR/CPC from API');
    }
    return insights;
  }

  /**
   * Get campaign insights with performance metrics.
   * Throws MetaApiError on API failure or incomplete pagination; an empty array
   * means the API positively returned no rows for the range.
   */
  async getCampaignInsights(adAccountId: string, dateStart: string, dateEnd: string, timeIncrement?: number): Promise<any[]> {
    const endpoint = `act_${adAccountId}/insights`;
    const timeIncrementParam = timeIncrement ? `&time_increment=${timeIncrement}` : '';
    // ✅ FIX: Use time_range JSON format (same as placement/demographic functions)
    // action_values contains "Zakupy w witrynie - wartość konwersji" (website purchase conversion value)
    // ✅ CRITICAL: Request inline_link_clicks and inline_link_click_ctr to match Meta Business Suite
    // Meta Business Suite uses "link clicks" not "all clicks" for CTR/CPC calculations
    // ✅ Ads Manager parity (Marketing API /adaccount/insights): unified attribution matches Ads Manager;
    //    limit + full pagination so exports are not truncated at the default ~25 rows per page.
    const params = `level=campaign&time_range={"since":"${dateStart}","until":"${dateEnd}"}${timeIncrementParam}&fields=campaign_id,campaign_name,spend,impressions,clicks,inline_link_clicks,ctr,inline_link_click_ctr,cpc,cost_per_inline_link_click,cpm,cpp,reach,frequency,conversions,actions,action_values,cost_per_action_type&limit=500&use_unified_attribution_setting=true`;
    const cacheKey = this.getCacheKey(endpoint, params);

    // Check cache first
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for campaign insights');
      return cached;
    }

    logger.info(`Meta API: Fetching campaign insights from API for ${dateStart} to ${dateEnd}`);
    
    const url = `${this.baseUrl}/${endpoint}?${params}&access_token=${this.accessToken}`;
    const response = await this.fetchAllInsightsPages(url);

    if (response.error) {
      // Core totals: THROW so callers never mistake an API failure for "no data"
      // and overwrite stored data with zeros.
      logger.error('Meta API: Campaign insights fetch failed:', response.error);
      throw toMetaApiError(response.error, response.partial === true);
    }

    const insights = response.data || [];
    this.setCachedResponse(cacheKey, insights);
    
    logger.info(`Meta API: Fetched ${insights.length} campaign insights (Ads Manager attribution + paginated)`);
    return insights;
  }

  /**
   * Get account information
   */
  async getAccountInfo(adAccountId: string): Promise<any> {
    const endpoint = `act_${adAccountId}`;
    const params = 'fields=id,name,account_status,currency,timezone_name,spend_cap';
    const cacheKey = this.getCacheKey(endpoint, params);

    // Check cache first
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for account info');
      return cached;
    }

    logger.info('Meta API: Fetching account info from API');
    
    const url = `${this.baseUrl}/${endpoint}?${params}&access_token=${this.accessToken}`;
    const response = await this.makeRequest(url);

    if (response.error) {
      logger.error('Meta API: Account info fetch failed:', response.error);
      return null;
    }

    this.setCachedResponse(cacheKey, response);
    
    logger.info('Meta API: Fetched account info');
    return response;
  }

  /**
   * List ad accounts accessible by the current access token.
   */
  async getAdAccounts(): Promise<Array<{ id: string; account_id?: string; name?: string; account_status?: number; currency?: string }>> {
    const url = `${this.baseUrl}/me/adaccounts?fields=id,account_id,name,account_status,currency&access_token=${this.accessToken}`;
    const response = await this.makeRequest(url);

    if (response.error) {
      logger.error('Meta API: Ad accounts fetch failed:', response.error);
      return [];
    }

    return response.data || [];
  }

  /**
   * Get placement performance data
   */
  async getPlacementPerformance(adAccountId: string, dateStart: string, dateEnd: string): Promise<any[]> {
    const endpoint = `act_${adAccountId}/insights`;
    const params = `since=${dateStart}&until=${dateEnd}&breakdowns=publisher_platform,platform_position`;
    const cacheKey = this.getCacheKey(endpoint, params);
    
    // Check cache first
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for placement performance');
      return cached;
    }

    logger.info('Meta API: Fetching placement performance from API');
    
    // 🔧 FIX: Include actions and action_values to get conversion data (reservations, reservation_value)
    const url = `${this.baseUrl}/${endpoint}?time_range={"since":"${dateStart}","until":"${dateEnd}"}&fields=impressions,clicks,spend,cpm,cpc,ctr,actions,action_values,conversions,conversion_values&breakdowns=publisher_platform,platform_position&limit=500&access_token=${this.accessToken}`;
    const response = await this.makeRequest(url);

    if (response.error) {
      logger.error('Meta API: Placement performance fetch failed:', response.error);
      return [];
    }

    const rawData = response.data || [];
    
    // 🔧 FIX: Transform data to create readable placement names and extract conversion metrics
    const transformedData = rawData.map((item: any) => {
      // Extract conversion actions (same logic as demographic and campaign processing)
      const actions = item.actions || [];
      const actionValues = item.action_values || [];
      
      // Find reservation-related conversions
      const reservationAction = actions.find((a: any) => 
        a.action_type === 'offsite_conversion.fb_pixel_purchase' ||
        a.action_type === 'offsite_conversion.fb_pixel_complete_registration' ||
        a.action_type === 'omni_purchase'
      );
      
      const reservationValueAction = actionValues.find((a: any) => 
        a.action_type === 'offsite_conversion.fb_pixel_purchase' ||
        a.action_type === 'offsite_conversion.fb_pixel_complete_registration' ||
        a.action_type === 'omni_purchase'
      );
      
      // Create readable placement name from publisher_platform and platform_position
      const platformName = this.translatePublisherPlatform(item.publisher_platform);
      const positionName = this.translatePlatformPosition(item.platform_position);
      const placement = positionName ? `${platformName} - ${positionName}` : platformName;
      
      return {
        placement,
        publisher_platform: item.publisher_platform,
        platform_position: item.platform_position,
        spend: parseFloat(item.spend || '0'),
        impressions: parseInt(item.impressions || '0'),
        clicks: parseInt(item.clicks || '0'),
        ctr: parseFloat(item.ctr || '0'),
        cpc: parseFloat(item.cpc || '0'),
        cpm: parseFloat(item.cpm || '0'),
        reservation_value: parseFloat(reservationValueAction?.value || '0'),
        reservations: parseInt(reservationAction?.value || '0')
      };
    });
    
    this.setCachedResponse(cacheKey, transformedData);
    
    logger.info(`Meta API: Fetched ${transformedData.length} placement records with conversion data`);
    return transformedData;
  }

  /**
   * Translate Meta publisher platform codes to Polish names
   */
  private translatePublisherPlatform(platform: string): string {
    const translations: { [key: string]: string } = {
      'facebook': 'Facebook',
      'instagram': 'Instagram',
      'messenger': 'Messenger',
      'audience_network': 'Audience Network',
      'whatsapp': 'WhatsApp',
      'unknown': 'Nieznane'
    };
    return translations[platform?.toLowerCase()] || platform || 'Nieznane';
  }

  /**
   * Translate Meta platform position codes to Polish names
   */
  private translatePlatformPosition(position: string): string {
    const translations: { [key: string]: string } = {
      'feed': 'Aktualności',
      'right_hand_column': 'Prawa kolumna',
      'instant_article': 'Artykuł natychmiastowy',
      'instream_video': 'Wideo w strumieniu',
      'marketplace': 'Marketplace',
      'rewarded_video': 'Wideo z nagrodą',
      'story': 'Stories',
      'search': 'Wyszukiwanie',
      'video_feeds': 'Filmy',
      'external': 'Zewnętrzne',
      'an_classic': 'AN Classic',
      'rewarded_video_interstitial': 'Wideo z nagrodą (pełny ekran)',
      'unknown': 'Nieznane'
    };
    return translations[position?.toLowerCase()] || position || '';
  }

  private extractReservationMetrics(item: any): { reservations: number; reservation_value: number } {
    const actions = item.actions || [];
    const actionValues = item.action_values || [];
    const reservationAction = actions.find((a: any) =>
      a.action_type === 'offsite_conversion.fb_pixel_purchase' ||
      a.action_type === 'offsite_conversion.fb_pixel_complete_registration' ||
      a.action_type === 'omni_purchase'
    );
    const reservationValueAction = actionValues.find((a: any) =>
      a.action_type === 'offsite_conversion.fb_pixel_purchase' ||
      a.action_type === 'offsite_conversion.fb_pixel_complete_registration' ||
      a.action_type === 'omni_purchase'
    );
    return {
      reservations: parseInt(reservationAction?.value || '0', 10),
      reservation_value: parseFloat(reservationValueAction?.value || '0'),
    };
  }

  /**
   * Geographic performance by country and region (Insights breakdowns=country,region).
   * Shape aligns with GoogleAdsGeographicPerformance rows used by PDF/report UI.
   */
  async getGeographicPerformance(adAccountId: string, dateStart: string, dateEnd: string): Promise<any[]> {
    const endpoint = `act_${adAccountId}/insights`;
    // v2: inline_link_clicks + unified attribution — matches campaign KPI contract.
    const params = `since=${dateStart}&until=${dateEnd}&breakdowns=country,region&link_clicks=1`;
    const cacheKey = this.getCacheKey(endpoint, params);

    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for geographic performance');
      return cached;
    }

    logger.info('Meta API: Fetching geographic performance from API');

    const fields =
      'impressions,clicks,inline_link_clicks,inline_link_click_ctr,cost_per_inline_link_click,spend,cpm,cpc,ctr,actions,action_values,conversions,conversion_values';
    const buildUrl = (breakdowns: string) =>
      `${this.baseUrl}/${endpoint}?time_range={"since":"${dateStart}","until":"${dateEnd}"}&fields=${fields}&breakdowns=${breakdowns}&limit=500&use_unified_attribution_setting=true&access_token=${this.accessToken}`;

    const combinedResponse = await this.fetchAllInsightsPages(buildUrl('country,region'));
    let rawRows = combinedResponse.data || [];
    let hadFetchError = false;

    if (combinedResponse.error && rawRows.length === 0) {
      logger.warn('Meta API: country,region geographic breakdown failed; falling back to separate country and region calls', combinedResponse.error);

      const [regionResponse, countryResponse] = await Promise.all([
        this.fetchAllInsightsPages(buildUrl('region')),
        this.fetchAllInsightsPages(buildUrl('country')),
      ]);

      if (regionResponse.error) {
        hadFetchError = true;
        logger.warn('Meta API: Region geographic fallback failed:', regionResponse.error);
      }
      if (countryResponse.error) {
        hadFetchError = true;
        logger.warn('Meta API: Country geographic fallback failed:', countryResponse.error);
      }

      const regionRows = (regionResponse.data || []).map((item: any) => ({
        ...item,
        country: item.country || 'PL',
      }));
      // Country rows are only needed for the "Zagranica" bucket; PL would
      // duplicate the region-level domestic totals.
      const foreignCountryRows = (countryResponse.data || []).filter((item: any) => {
        const country = String(item.country || '').trim().toUpperCase();
        return country && country !== 'PL';
      });

      rawRows = [...regionRows, ...foreignCountryRows];
    }

    type Bucket = {
      countryCode: string;
      countryName: string;
      regionName: string;
      spend: number;
      impressions: number;
      clicks: number;
      conversions: number;
      conversion_value: number;
      reservations: number;
      reservation_value: number;
    };

    const buckets = new Map<string, Bucket>();

    for (const item of rawRows) {
      const countryCode = String(item.country || '').trim().toUpperCase() || 'UNKNOWN';
      const regionName = String(item.region || '(nieznane)').trim() || '(nieznane)';
      const key = `${countryCode}::${regionName}`;
      const { reservations, reservation_value } = this.extractReservationMetrics(item);
      const spend = parseFloat(item.spend || '0');
      const impressions = parseInt(item.impressions || '0', 10);
      // Canonical: link clicks per region — same metric as campaign totals / Ads Manager.
      const clicks = parseInt(item.inline_link_clicks || item.clicks || '0', 10);
      const conversions = parseInt(item.conversions || '0', 10) || reservations;
      const conversion_value = reservation_value;

      const bucket = buckets.get(key) ?? {
        countryCode,
        countryName: countryCode,
        regionName,
        spend: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        conversion_value: 0,
        reservations: 0,
        reservation_value: 0,
      };
      bucket.spend += spend;
      bucket.impressions += impressions;
      bucket.clicks += clicks;
      bucket.conversions += conversions;
      bucket.conversion_value += conversion_value;
      bucket.reservations += reservations;
      bucket.reservation_value += reservation_value;
      buckets.set(key, bucket);
    }

    const transformedData = Array.from(buckets.values())
      .filter((row) => row.spend > 0 || row.impressions > 0 || row.clicks > 0 || row.reservation_value > 0)
      .map((row) => ({
        countryCode: row.countryCode === 'UNKNOWN' ? null : row.countryCode,
        countryName: row.countryName,
        regionName: row.regionName,
        cityName: '(nieznane)',
        spend: row.spend,
        impressions: row.impressions,
        clicks: row.clicks,
        ctr: row.impressions > 0 ? (row.clicks / row.impressions) * 100 : 0,
        cpc: row.clicks > 0 ? row.spend / row.clicks : 0,
        conversions: row.conversions,
        conversion_value: row.conversion_value,
        reservations: row.reservations,
        reservation_value: row.reservation_value,
        roas: row.spend > 0 ? row.reservation_value / row.spend : 0,
      }))
      .sort((a, b) => b.reservation_value - a.reservation_value || b.spend - a.spend);

    // Supplementary breakdown: a failed fetch degrades to fewer/no rows, but don't
    // cache that degraded result as if it were complete.
    if (!hadFetchError) {
      this.setCachedResponse(cacheKey, transformedData);
    }
    logger.info(`Meta API: Fetched ${transformedData.length} geographic records with conversion data`);
    return transformedData;
  }

  /**
   * Get demographic performance data with conversion actions
   */
  async getDemographicPerformance(adAccountId: string, dateStart: string, dateEnd: string): Promise<any[]> {
    const endpoint = `act_${adAccountId}/insights`;
    const params = `since=${dateStart}&until=${dateEnd}&breakdowns=age,gender`;
    const cacheKey = this.getCacheKey(endpoint, params);
    
    // Check cache first
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for demographic performance');
      return cached;
    }

    logger.info('Meta API: Fetching demographic performance from API (with conversion actions)');
    
    // 🔧 FIX: Include actions and action_values to get conversion data (reservation_value, etc.)
    const url = `${this.baseUrl}/${endpoint}?time_range={"since":"${dateStart}","until":"${dateEnd}"}&fields=impressions,clicks,spend,cpm,cpc,ctr,actions,action_values,conversions,conversion_values&breakdowns=age,gender&limit=500&access_token=${this.accessToken}`;
    const response = await this.makeRequest(url);

    if (response.error) {
      logger.error('Meta API: Demographic performance fetch failed:', response.error);
      return [];
    }

    // 🔧 FIX: Transform data to extract conversion metrics (same as campaign data)
    const rawData = response.data || [];
    const transformedData = rawData.map(item => {
      // Extract conversion actions
      const actions = item.actions || [];
      const actionValues = item.action_values || [];
      
      // Find reservation-related conversions (same logic as campaign processing)
      const reservationAction = actions.find((a: any) => 
        a.action_type === 'offsite_conversion.fb_pixel_purchase' ||
        a.action_type === 'offsite_conversion.fb_pixel_complete_registration' ||
        a.action_type === 'omni_purchase'
      );
      
      const reservationValueAction = actionValues.find((a: any) => 
        a.action_type === 'offsite_conversion.fb_pixel_purchase' ||
        a.action_type === 'offsite_conversion.fb_pixel_complete_registration' ||
        a.action_type === 'omni_purchase'
      );
      
      return {
        ...item,
        reservation_value: parseFloat(reservationValueAction?.value || '0'),
        reservations: parseInt(reservationAction?.value || '0')
      };
    });
    
    this.setCachedResponse(cacheKey, transformedData);
    
    logger.info(`Meta API: Fetched ${transformedData.length} demographic records with conversion data`);
    return transformedData;
  }

  /**
   * Get ad relevance diagnostics data
   */
  async getAdRelevanceResults(adAccountId: string, dateStart: string, dateEnd: string): Promise<any[]> {
    const endpoint = `act_${adAccountId}/insights`;
    const params = `since=${dateStart}&until=${dateEnd}&level=ad`;
    const cacheKey = this.getCacheKey(endpoint, params);
    
    // Check cache first
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      logger.info('Meta API: Cache hit for ad relevance results');
      return cached;
    }

    logger.info('Meta API: Fetching ad relevance results from API');
    
    // Note: quality_score_organic doesn't exist in Meta API - removed
    const url = `${this.baseUrl}/${endpoint}?time_range={"since":"${dateStart}","until":"${dateEnd}"}&fields=impressions,clicks,spend,quality_score_ectr,quality_score_ecvr,engagement_rate_ranking,conversion_rate_ranking&level=ad&limit=500&access_token=${this.accessToken}`;
    const response = await this.makeRequest(url);

    if (response.error) {
      logger.error('Meta API: Ad relevance fetch failed:', response.error);
      return [];
    }

    const data = response.data || [];
    this.setCachedResponse(cacheKey, data);
    
    logger.info(`Meta API: Fetched ${data.length} ad relevance records`);
    return data;
  }

  /**
   * Clear cache for this service instance
   */
  clearCache(): void {
    const tokenHash = this.hashToken(this.accessToken);
    
    // Clear only entries for this token
    const keysToDelete: string[] = [];
    for (const key of optimizedApiCache['cache'].keys()) {
      if (key.startsWith(tokenHash)) {
        keysToDelete.push(key);
      }
    }

    keysToDelete.forEach(key => {
      optimizedApiCache['delete'](key);
    });

    logger.info(`Meta API: Cleared ${keysToDelete.length} cache entries for current token`);
  }

  /**
   * Get cache statistics
   */
  getCacheStats() {
    return optimizedApiCache.getStats();
  }

  /**
   * Validate token with caching
   */
  async validateToken(): Promise<{ valid: boolean; error?: string }> {
    const cacheKey = this.getCacheKey('token_validation');
    
    // Check cache first (shorter cache for validation)
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const url = `${this.baseUrl}/me?access_token=${this.accessToken}`;
      const response = await this.makeRequest(url);

      const result = {
        valid: !response.error,
        error: response.error?.message
      };

      // Cache validation result for 2 minutes
      this.setCachedResponse(cacheKey, result);
      
      return result;

    } catch (error) {
      const result = {
        valid: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      };
      
      this.setCachedResponse(cacheKey, result);
      return result;
    }
  }

  /**
   * Convert a short-lived token to a long-lived token.
   * Requires META_APP_ID and META_APP_SECRET (server-side only).
   */
  async convertToLongLivedToken(): Promise<{ success: boolean; token?: string; error?: string }> {
    try {
      const appId = process.env.META_APP_ID;
      const appSecret = process.env.META_APP_SECRET;

      if (!appId || !appSecret) {
        return {
          success: false,
          error: 'Meta App ID and App Secret are required for token conversion. Please check your environment variables.'
        };
      }

      const response = await fetch(
        `${this.baseUrl}/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${this.accessToken}`
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return {
          success: false,
          error: `Token conversion failed: ${errorData.error?.message || 'Unknown error'}`
        };
      }

      const data: LongLivedTokenResponse = await response.json();

      if (!data.access_token) {
        return { success: false, error: 'No access token received from Meta API' };
      }

      return { success: true, token: data.access_token };
    } catch (error) {
      return {
        success: false,
        error: `Token conversion error: ${error instanceof Error ? error.message : 'Unknown error'}`
      };
    }
  }

  /**
   * Validate the token, verify required ad permissions, and convert short-lived
   * tokens to long-lived ones when possible.
   */
  async validateAndConvertToken(): Promise<{
    valid: boolean;
    error?: string;
    permissions?: string[];
    convertedToken?: string;
    isLongLived?: boolean;
    expiresAt?: Date | null | undefined;
    tokenInfo?: TokenInfo;
  }> {
    try {
      const tokenInfoResult = await this.getTokenInfo();

      if (!tokenInfoResult.success) {
        return {
          valid: false,
          error: tokenInfoResult.error || 'Failed to get token information',
          isLongLived: false
        };
      }

      const { info: tokenInfo, expiresAt, isLongLived } = tokenInfoResult;

      if (!tokenInfo?.is_valid) {
        return { valid: false, error: 'Token is invalid or has been revoked', isLongLived: false };
      }

      const requiredScopes = ['ads_read', 'ads_management'];
      const hasRequiredScopes = requiredScopes.every(scope => tokenInfo.scopes?.includes(scope));

      if (!hasRequiredScopes) {
        return {
          valid: false,
          error: `Token missing required permissions. Need: ${requiredScopes.join(', ')}. Found: ${tokenInfo.scopes?.join(', ') || 'none'}`,
          isLongLived,
          expiresAt: expiresAt || null,
          tokenInfo
        };
      }

      // Verify the token can actually read ad accounts
      try {
        const adAccountsResponse = await fetch(
          `${this.baseUrl}/me/adaccounts?fields=id,name,account_id&access_token=${this.accessToken}`
        );

        if (adAccountsResponse.status === 403) {
          return {
            valid: false,
            error: 'Access token does not have required permissions. Need: ads_read, ads_management',
            isLongLived,
            expiresAt,
            tokenInfo
          };
        }

        const adAccountsData = await adAccountsResponse.json();

        if (adAccountsData.error) {
          return {
            valid: false,
            error: `Ad accounts access error: ${adAccountsData.error.message}`,
            isLongLived,
            expiresAt,
            tokenInfo
          };
        }

        if (isLongLived) {
          return {
            valid: true,
            permissions: tokenInfo.scopes,
            isLongLived: true,
            expiresAt: expiresAt || null,
            tokenInfo
          };
        }

        // Short-lived token: attempt conversion (server-side only)
        const conversionResult = await this.convertToLongLivedToken();

        if (conversionResult.success && conversionResult.token) {
          return {
            valid: true,
            permissions: tokenInfo.scopes,
            convertedToken: conversionResult.token,
            isLongLived: true,
            expiresAt: null,
            tokenInfo
          };
        }

        // Conversion not possible (e.g. missing app secret) but token is still valid
        return {
          valid: true,
          permissions: tokenInfo.scopes,
          isLongLived: false,
          expiresAt,
          tokenInfo
        };
      } catch (adAccountsError) {
        return {
          valid: false,
          error: 'Cannot access ad accounts. Token may lack required permissions.',
          isLongLived,
          expiresAt,
          tokenInfo
        };
      }
    } catch (error) {
      return {
        valid: false,
        error: `Network error or invalid token: ${error instanceof Error ? error.message : 'Unknown error'}`,
        isLongLived: false
      };
    }
  }

  /**
   * Validate a specific ad account ID with the current token
   */
  async validateAdAccount(adAccountId: string): Promise<{ valid: boolean; error?: string; account?: any }> {
    try {
      const cleanAccountId = adAccountId.replace('act_', '');

      const response = await fetch(
        `${this.baseUrl}/act_${cleanAccountId}?fields=id,name,account_id,account_status,currency,timezone_name&access_token=${this.accessToken}`
      );

      if (response.status === 403) {
        return { valid: false, error: 'Access denied to this ad account. Check permissions or account ID.' };
      }

      if (response.status === 404) {
        return { valid: false, error: 'Ad account not found. Please check the account ID.' };
      }

      const data = await response.json();

      if (data.error) {
        return { valid: false, error: `Ad account error: ${data.error.message}` };
      }

      return {
        valid: true,
        account: {
          id: data.id,
          name: data.name,
          account_id: data.account_id,
          account_status: data.account_status,
          currency: data.currency,
          timezone_name: data.timezone_name
        }
      };
    } catch (error) {
      return { valid: false, error: 'Network error or invalid ad account ID' };
    }
  }

  /**
   * Generate a summary report (account totals + campaigns) for a date range.
   */
  async generateClientReport(adAccountId: string, dateStart: string, dateEnd: string): Promise<any> {
    try {
      // Fetched for side-effect/cache warming; not currently merged into the summary.
      await this.getAccountInsights(adAccountId, dateStart, dateEnd);

      const campaigns = await this.getCampaignInsights(adAccountId, dateStart, dateEnd);
      const allCampaigns = await this.getCampaigns(adAccountId);

      const totalSpend = campaigns.reduce((sum, c) => sum + (c.spend || 0), 0);
      const totalImpressions = campaigns.reduce((sum, c) => sum + (c.impressions || 0), 0);
      const totalClicks = campaigns.reduce((sum, c) => sum + (c.clicks || 0), 0);
      const totalConversions = campaigns.reduce((sum, c) => sum + (c.conversions || 0), 0);

      const averageCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
      const averageCpc = totalClicks > 0 ? totalSpend / totalClicks : 0;
      const averageCpa = totalConversions > 0 ? totalSpend / totalConversions : 0;

      const activeCampaigns = allCampaigns.filter((c) => c.status === 'ACTIVE').length;

      return {
        account_summary: {
          total_spend: totalSpend,
          total_impressions: totalImpressions,
          total_clicks: totalClicks,
          total_conversions: totalConversions,
          average_ctr: averageCtr,
          average_cpc: averageCpc,
          average_cpa: averageCpa,
          active_campaigns: activeCampaigns,
          total_campaigns: allCampaigns.length,
        },
        campaigns,
        date_range: { start: dateStart, end: dateEnd },
        generated_at: new Date().toISOString(),
      };
    } catch (error) {
      logger.error('Error generating client report:', error);
      throw error;
    }
  }
}

/**
 * Global cache management functions
 */
export function getGlobalCacheStats() {
  return optimizedApiCache.getStats();
}

export function clearGlobalCache() {
  optimizedApiCache.clear();
}

export function destroyGlobalCache() {
  optimizedApiCache.destroy();
}

// Export the optimized cache for monitoring
export { optimizedApiCache };

// Export with legacy name for backward compatibility
export { MetaAPIServiceOptimized as MetaAPIService };
