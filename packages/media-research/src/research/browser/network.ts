import type { BrowserContext } from 'playwright-core';
import { createCdpBrowserNetwork, type BrowserPageNetwork } from './cdpNetwork';
import {
  fulfillResearchRoute,
  raceAbort,
  readBrowserBody,
  recordBrowserNetworkIssue,
  type BrowserNetworkIssue,
  type BrowserNetworkOptions,
  type ResearchBrowserRoute,
} from './routeFulfill';

export {
  fulfillResearchRoute,
  raceAbort,
  readBrowserBody,
  type BrowserNetworkIssue,
  type BrowserNetworkOptions,
  type ResearchBrowserRoute,
};

/** All HTTP bytes use the existing research session. NEVER route.continue/fetch.
 * Chromium redirect interception uses public CDP because PW skips redirected routes. */
export async function installBrowserNetwork(
  context: BrowserContext,
  options: BrowserNetworkOptions,
): Promise<BrowserPageNetwork> {
  await context.routeWebSocket('**/*', (socket) => {
    recordBrowserNetworkIssue(
      options,
      socket.url(),
      'WebSocket is not qualified for the research network bridge',
    );
    socket.close({ code: 1008, reason: 'research WebSocket unavailable' });
  });
  return createCdpBrowserNetwork(context, options);
}
