// Where the E2E server listens (playwright.config.ts). SPROCKT_E2E_PORT picks the port when the
// default is taken; preview subdomains resolve on `<id>-<port>-pv.localhost:<E2E_PORT>`.

export const E2E_PORT = Number(process.env.SPROCKT_E2E_PORT ?? 4173);
export const E2E_ORIGIN = `http://localhost:${E2E_PORT}`;
