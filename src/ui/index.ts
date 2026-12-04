// UI public surface — only what other modules actually import.
//
// This barrel used to re-export every formatter, spinner, status line, diff
// renderer, event bus and theme helper. None of those extra symbols had an
// importer (knip), so the barrel advertised a large dead API and pulled the
// whole UI module graph into any consumer (refactor F8). Import from the owning
// module directly when you need something else.

export { formatBanner, formatToolResult, setBareMode } from './formatter.js';
