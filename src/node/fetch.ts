/** Entry point `rental-sync/fetch`. Needs Node: it uses its DNS, TLS and HTTP modules. */

import type { CalendarInput } from "../sync.js";
import { type DownloadOptions, downloadCalendar } from "./download.js";

export { type DownloadOptions, normalizeFeedUrl } from "./download.js";

/** A calendar behind a link. Treat the link as a password: whoever has it can read the calendar. */
export function remoteCalendar(link: string, options: DownloadOptions = {}): CalendarInput {
  return { read: () => downloadCalendar(link, options) };
}
