// static-hosts.ts — hosts that serve FreeGent as static files with no local /api/proxy server.
// On these, proxied calls go through the default CF Worker (config.ts DEFAULT_CF_WORKER), and
// cf-worker/worker.js ALLOWED_ORIGINS lists freegent.ai, www.freegent.ai and the local development origins, none of them a *.github.io or *.pages.dev host: a copy served from a *.github.io or *.pages.dev host of its own is a static host here, but the Worker
// refuses its origin (fail closed; admitting the wildcard would let any such page spend the guest quota). A fork adds its own origin to ALLOWED_ORIGINS.

const STATIC_HOSTS = new Set(['freegent.ai', 'www.freegent.ai']);

export function isStaticHost(host: string): boolean {
    return STATIC_HOSTS.has(host) || host.endsWith('.github.io') || host.endsWith('.pages.dev');
}
