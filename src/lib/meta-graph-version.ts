/**
 * Meta Graph / Marketing API version used by every request.
 *
 * Meta serves an expired version as the oldest available one: in December 2026
 * calls to v18.0–v24.0 were answered as v25.0 (response header
 * `facebook-api-version`). Pinning the version we actually get keeps requests
 * explicit; Belmonte 07–13.12.2026 returned identical phone metrics on v25–v27.
 * Override with META_GRAPH_API_VERSION (e.g. "v27.0") after checking the data.
 */
export const META_GRAPH_API_VERSION =
  (typeof process !== 'undefined' && process.env?.META_GRAPH_API_VERSION?.trim()) || 'v25.0';

export const META_GRAPH_BASE_URL = `https://graph.facebook.com/${META_GRAPH_API_VERSION}`;
