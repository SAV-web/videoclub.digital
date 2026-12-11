// Ambient typings for Cloudflare Workers Cache API & fetch `cf` extension
interface CacheStorage {
  readonly default: Cache;
}

interface RequestInit {
  cf?: {
    cacheTtl?: number;
    cacheEverything?: boolean;
    [key: string]: unknown;
  };
}
