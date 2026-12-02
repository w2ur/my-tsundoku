/// <reference no-default-lib="true" />
/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { defaultCache } from "@serwist/next/worker";
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";
import { NetworkOnly, Serwist } from "serwist";
import { isReadingOrderRequest, isSupabaseApiRequest } from "../lib/sw-routes";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  // Must precede defaultCache: its final cross-origin rule would otherwise
  // serve Supabase reads from a 1-hour cache, and its same-origin /api/* rule would
  // cache the per-account reading-order answer. First match wins.
  runtimeCaching: [
    {
      matcher: ({ url }) => isSupabaseApiRequest(url),
      handler: new NetworkOnly(),
    },
    {
      matcher: ({ url }) => isReadingOrderRequest(url),
      handler: new NetworkOnly(),
    },
    ...defaultCache,
  ],
  fallbacks: {
    entries: [
      {
        url: "/~offline",
        matcher({ request }) {
          return request.destination === "document";
        },
      },
    ],
  },
});

serwist.addEventListeners();
