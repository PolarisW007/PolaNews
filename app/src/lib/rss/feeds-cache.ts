import type { Feed } from '../types';

let feedsCache: { data: Feed[]; ts: number } | null = null;
const FEEDS_CACHE_TTL = 120_000;

export function getCachedFeeds(): Feed[] | null {
  if (!feedsCache || Date.now() - feedsCache.ts >= FEEDS_CACHE_TTL) return null;
  return feedsCache.data;
}

export function cacheFeeds(feeds: Feed[]): void {
  feedsCache = { data: feeds, ts: Date.now() };
}

export function invalidateFeedsCache(): void {
  feedsCache = null;
}
