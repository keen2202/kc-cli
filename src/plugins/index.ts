// Plugin public surface — only the manager is consumed (dynamically, from the
// bootstrap layer). Loader helpers and manifest types are imported from their
// owning modules when needed (refactor F8).

export { PluginManager } from './plugin-manager.js';
