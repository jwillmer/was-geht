/**
 * Every route the server answers, and whether a paired DEVICE may use it.
 *
 * A device (`src/api/devices.ts`) browses as its user, but a wall tablet anybody in the room can
 * touch is not that user: it may look, favourite, record a visit, snooze and bookmark, and that
 * is all. This list is the one place that says so, and it is DENY BY DEFAULT: `deviceMay`
 * answers false for anything not listed here as `allow`, so a route somebody adds next year is
 * closed to devices until a person opens it. A route that is missing here
 * altogether does not exist: `app.ts` answers 404 for it, wherever its handler is written.
 *
 * Paths are templates: `:id` is digits, `:slug` is one path segment (a place by id or slug),
 * exactly the shapes the regular expressions in `app.ts` accept.
 *
 * Pages, `/media/`, `/tiles/` and the static assets are not routed here: the check in
 * `app.ts` applies to `/api/` and `/auth/` only. The server is the only enforcement; the UI
 * hiding buttons on a device is a courtesy.
 *
 * `/tiles/<name>.pmtiles` (the map, `src/api/tiles.ts`) is in that static class on purpose, next
 * to `/media/`: read-only bytes that say nothing about the household, which a device needs to
 * draw the same map its user sees. It sits behind the sign-in gate like `/media/` (401 JSON
 * while signed out) and is not in `PUBLIC_PATHS`; whatever later opens the pictures to an
 * anonymous guest should open `/tiles/` with them, because a guest's card shows both.
 *
 * WHETHER AN ANONYMOUS GUEST MAY USE IT, the same way. With `WASGEHT_PUBLIC=on` somebody with
 * no session, no device cookie and no bearer token may read the app (`app.ts`, the gate).
 * `anon` is deny by default exactly like `device`: an entry without `anon: "allow"` answers a
 * guest with 401 `{reason: "guest"}`, so a route added next year stays closed to strangers until
 * a person opens it here. Only reads of the corpus are open: nothing a household wrote, and no
 * write at all (a guest's own state lives in their browser, `public/js/guest.js`). The reads
 * answer a guest as `ANON_USER_ID`, which belongs to no household, so the personal half of each
 * answer is empty. With public mode off this field changes nothing.
 *
 * Outside this list, a guest gets pages, static assets, `/tiles/` and `/media/`. `/media/` is
 * ANON-ALLOWED BUT FREE ONLY, for a guest and a signed-in household alike: `serveMedia` hands out
 * a rendition only when the picture is free, and one whose rights are unverified goes to nobody.
 */

export type RouteClass = {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly device: "allow" | "deny";
  /** Absent means "deny". */
  readonly anon?: "allow" | "deny";
};

export const ROUTE_CLASSES: readonly RouteClass[] = [
  // ---- sign-in
  { method: "GET", path: "/auth/me", device: "allow", anon: "allow" },
  { method: "POST", path: "/auth/logout", device: "deny" },
  { method: "GET", path: "/auth/google/start", device: "deny", anon: "allow" },
  { method: "GET", path: "/auth/google/callback", device: "deny", anon: "allow" },
  // Allowed so a tablet that is already paired can take a fresh code ("Neu koppeln") without
  // first having its cookies cleared. It needs a valid code, which only the user can mint.
  { method: "POST", path: "/auth/device/redeem", device: "allow" },

  // ---- reads
  { method: "GET", path: "/api/meta", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/weather", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/outings", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/outings/:slug", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/events", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/events/:id", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/hosts", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/people", device: "allow" },
  { method: "GET", path: "/api/collections", device: "allow" },
  { method: "GET", path: "/api/collections/:id/items", device: "allow" },
  { method: "GET", path: "/api/bookmarks", device: "allow" },
  { method: "GET", path: "/api/auswahl", device: "allow", anon: "allow" },
  { method: "GET", path: "/api/interactions/recent", device: "allow" },
  { method: "GET", path: "/api/discarded", device: "deny" },
  { method: "GET", path: "/api/push/config", device: "deny" },
  { method: "GET", path: "/api/push/subscriptions", device: "deny" },
  { method: "GET", path: "/api/notifications", device: "deny" },
  { method: "GET", path: "/api/devices", device: "deny" },

  // ---- writes a device may make, each marked `via = 'device:<id>'` by the server
  { method: "POST", path: "/api/visits", device: "allow" },
  { method: "POST", path: "/api/outings/:id/snooze", device: "allow" },
  { method: "POST", path: "/api/outings/:id/unsnooze", device: "allow" },
  { method: "POST", path: "/api/events/:id/bookmark", device: "allow" },
  { method: "POST", path: "/api/collections/:id/items", device: "allow" },
  // Only ever the account's own "Favoriten" list, name and kind fixed by the server.
  { method: "POST", path: "/api/favourites", device: "allow" },
  { method: "POST", path: "/api/interactions", device: "allow" },
  { method: "DELETE", path: "/api/events/:id/bookmark", device: "allow" },
  { method: "DELETE", path: "/api/collections/:id/items/:id", device: "allow" },

  // ---- writes only a signed-in person may make
  { method: "POST", path: "/api/outings/unsnooze-all", device: "deny" },
  { method: "POST", path: "/api/outings/:id/discard", device: "deny" },
  { method: "POST", path: "/api/outings/:id/undiscard", device: "deny" },
  { method: "POST", path: "/api/people", device: "deny" },
  { method: "POST", path: "/api/push/subscribe", device: "deny" },
  { method: "POST", path: "/api/push/unsubscribe", device: "deny" },
  { method: "POST", path: "/api/push/test", device: "deny" },
  { method: "POST", path: "/api/collections", device: "deny" },
  { method: "PATCH", path: "/api/collections/:id", device: "deny" },
  { method: "DELETE", path: "/api/collections/:id", device: "deny" },
  { method: "DELETE", path: "/api/visits/:id", device: "deny" },
  { method: "POST", path: "/api/devices", device: "deny" },
  { method: "POST", path: "/api/devices/:id/pairing", device: "deny" },
  { method: "PATCH", path: "/api/push/toggles", device: "deny" },
  { method: "PATCH", path: "/api/people/:id", device: "deny" },
  { method: "PATCH", path: "/api/outings/:id/facts", device: "deny" },
  { method: "DELETE", path: "/api/people/:id", device: "deny" },
  { method: "DELETE", path: "/api/devices/:id", device: "deny" },

  // ---- photos of a place: a signed-in person uploads, the owner reviews (`submissions.ts`)
  { method: "POST", path: "/api/outings/:id/photos", device: "deny" },
  { method: "GET", path: "/api/photos/mine", device: "deny" },
  { method: "DELETE", path: "/api/photos/:id", device: "deny" },
  { method: "GET", path: "/api/photos/pending", device: "deny" },
  { method: "GET", path: "/api/photos/:id/preview", device: "deny" },
  { method: "POST", path: "/api/photos/:id/approve", device: "deny" },
  { method: "POST", path: "/api/photos/:id/reject", device: "deny" },

  // ---- a guest's browser store, merged into the account at its first sign-in
  { method: "POST", path: "/api/guest/import", device: "deny" },

  // ---- the household: membership, invites and the assistant's keys, a signed-in person only
  { method: "GET", path: "/api/household", device: "deny" },
  { method: "POST", path: "/api/household/invites", device: "deny" },
  { method: "DELETE", path: "/api/household/invites/:id", device: "deny" },
  { method: "POST", path: "/api/household/invite/preview", device: "deny" },
  { method: "POST", path: "/api/household/join", device: "deny" },
  { method: "POST", path: "/api/household/leave", device: "deny" },
  { method: "DELETE", path: "/api/household/members/:id", device: "deny" },
  { method: "POST", path: "/api/household/assist-keys", device: "deny" },
  { method: "DELETE", path: "/api/household/assist-keys/:id", device: "deny" },

  // ---- the voice assistant's own writes (`ASSIST_WRITES`): its bearer token only
  { method: "POST", path: "/api/assist/visit", device: "deny" },
  { method: "POST", path: "/api/assist/visit/undo", device: "deny" },
  { method: "POST", path: "/api/assist/favourite", device: "deny" },
  { method: "POST", path: "/api/assist/snooze", device: "deny" },
  { method: "POST", path: "/api/assist/unsnooze", device: "deny" },
];

/** A template as an anchored expression with the same segment shapes `app.ts` matches. */
const compile = (template: string): RegExp =>
  new RegExp(
    `^${template
      .split("/")
      .map((seg) => (seg === ":id" ? "\\d+" : seg === ":slug" ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("/")}$`,
  );

const ALLOWED: ReadonlyArray<{ method: string; re: RegExp }> = ROUTE_CLASSES.filter(
  (r) => r.device === "allow",
).map((r) => ({ method: r.method, re: compile(r.path) }));

/**
 * Whether a paired device may make this request. Deny by default: an unknown method, an unknown
 * path, or a known path with the wrong method is false.
 */
export function deviceMay(method: string | undefined, path: string): boolean {
  return ALLOWED.some((r) => r.method === method && r.re.test(path));
}

const ANON_ALLOWED: ReadonlyArray<{ method: string; re: RegExp }> = ROUTE_CLASSES.filter(
  (r) => r.anon === "allow",
).map((r) => ({ method: r.method, re: compile(r.path) }));

/**
 * Whether an anonymous guest (public mode, nobody signed in, no token) may make this request.
 * Deny by default, matched exactly as `deviceMay` matches.
 */
export function anonMay(method: string | undefined, path: string): boolean {
  return ANON_ALLOWED.some((r) => r.method === method && r.re.test(path));
}

/** Exposed for the classification test, so it matches exactly as `deviceMay` does. */
export const routeMatcher = compile;
