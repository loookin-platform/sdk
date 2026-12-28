import { onNavigation } from "./core/address";
import type { Properties } from "./core/types";

export interface AutoTrackOptions {
  /** Send `page_viewed` on load and on every in-app navigation. */
  pageViews?: boolean;
  /** Send `campaign_arrived` once when the page is opened with UTM parameters. */
  campaigns?: boolean;
}

const UTM = ["utm_source", "utm_medium", "utm_campaign"] as const;

/** The server refuses an event with a text property over 1000 characters; a long address must not cost the event. */
const clip = (text: string) => text.slice(0, 1000);

/** Where the visitor came from, without the query string and the hash: they may carry personal data. */
function referrerPage(): string {
  try {
    const url = new URL(document.referrer);
    return clip(`${url.protocol}//${url.host}${url.pathname}`);
  } catch {
    return ""; // no referrer
  }
}

/**
 * Starts the automatic events that were asked for. Call once per page load.
 * `track` must never throw.
 */
export function startAutoTrack(options: AutoTrackOptions, track: (event: string, properties: Properties) => void) {
  if (options.campaigns === true) {
    const query = new URLSearchParams(location.search);
    const properties: Properties = {};
    for (const name of UTM) {
      const value = query.get(name);
      if (value) properties[name] = clip(value);
    }
    if (Object.keys(properties).length) track("campaign_arrived", { ...properties, landing_page: clip(location.pathname) });
  }

  if (options.pageViews !== true) return;

  // One event per path change, however many history calls a router makes.
  let last: string | undefined;
  const pageViewed = () => {
    const page = clip(location.pathname);
    if (page === last) return;
    // The referrer describes how the visitor arrived, so it goes with the first view only.
    const referrer = last === undefined ? referrerPage() : "";
    last = page;
    track("page_viewed", referrer ? { page, referrer } : { page });
  };

  onNavigation(pageViewed);
  pageViewed();
}
