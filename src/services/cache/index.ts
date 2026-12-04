// Cache system — public surface.
//
// Consumers only ever import `getCacheManager` (10 call sites) and
// `TieredCache` (LSP diagnostics). The rest of the barrel — including the
// `createRequire`-based dashboard printer — had no importer and was removed in
// refactor F8.

export { TieredCache, type CacheEntry, type CacheStats, type TieredCacheOptions } from './TieredCache.js';
export { getCacheManager } from './CacheManager.js';
