/**
 * What a paired DEVICE (a wall tablet) is offered, control by control.
 *
 * The server is the only enforcement: `src/api/routes.ts` says which routes a device may use
 * and refuses the rest with 403. This table is the courtesy on top — a button whose request
 * will be refused is not drawn on a device at all. Each control names the routes it calls, and
 * `device.test.mjs` checks every `device` flag here against `deviceMay` in `routes.ts`, so a
 * control cannot be offered on a device whose route the allow-list denies.
 *
 * Deny by default, like the server: a control that is not listed here is not offered.
 */

/** The line the server answers with on a refused route, and what the app says in its place. */
export const DEVICE_REFUSED = "Auf diesem Gerät nicht möglich.";

/** What a tablet is told once its device was removed or ran out: in the app and on /koppeln. */
export const DEVICE_GONE = "Dieses Gerät ist nicht mehr gekoppelt. Bitte in den Einstellungen neu koppeln.";

/** @type {Record<string, {device: boolean, routes: Array<[string, string]>}>} */
export const DEVICE_CONTROLS = {
  // ---- hidden on a device
  // The gear: the household roster, the devices list, push, and "Abmelden" all live behind it.
  settings: {
    device: false,
    routes: [
      ["POST", "/auth/logout"],
      ["POST", "/api/people"],
      ["PATCH", "/api/people/:id"],
      ["DELETE", "/api/people/:id"],
      ["GET", "/api/devices"],
      ["POST", "/api/devices"],
      ["DELETE", "/api/devices/:id"],
    ],
  },
  // The bell in the header: reminders are push, and push belongs to a phone.
  notifications: {
    device: false,
    routes: [
      ["GET", "/api/notifications"],
      ["GET", "/api/push/config"],
      ["GET", "/api/push/subscriptions"],
      ["POST", "/api/push/subscribe"],
      ["POST", "/api/push/unsubscribe"],
      ["POST", "/api/push/test"],
      ["PATCH", "/api/push/toggles"],
    ],
  },
  discard: { device: false, routes: [["POST", "/api/outings/:id/discard"]] },
  undiscard: { device: false, routes: [["POST", "/api/outings/:id/undiscard"]] },
  answerFact: { device: false, routes: [["PATCH", "/api/outings/:id/facts"]] },
  deleteVisit: { device: false, routes: [["DELETE", "/api/visits/:id"]] },
  newList: { device: false, routes: [["POST", "/api/collections"]] },
  editList: { device: false, routes: [["PATCH", "/api/collections/:id"], ["DELETE", "/api/collections/:id"]] },
  unsnoozeAll: { device: false, routes: [["POST", "/api/outings/unsnooze-all"]] },

  // ---- kept on a device
  visit: { device: true, routes: [["POST", "/api/visits"]] },
  snooze: { device: true, routes: [["POST", "/api/outings/:id/snooze"]] },
  unsnooze: { device: true, routes: [["POST", "/api/outings/:id/unsnooze"]] },
  favourite: {
    device: true,
    routes: [
      ["GET", "/api/collections"],
      ["POST", "/api/collections/:id/items"],
      ["DELETE", "/api/collections/:id/items/:id"],
    ],
  },
  listItem: {
    device: true,
    routes: [
      ["GET", "/api/collections"],
      ["GET", "/api/collections/:id/items"],
      ["POST", "/api/collections/:id/items"],
      ["DELETE", "/api/collections/:id/items/:id"],
    ],
  },
  bookmark: {
    device: true,
    routes: [
      ["POST", "/api/events/:id/bookmark"],
      ["DELETE", "/api/events/:id/bookmark"],
    ],
  },
};

/** Whether a device is offered this control. Unknown controls are not. */
export function deviceOffers(control) {
  return Object.hasOwn(DEVICE_CONTROLS, control) && DEVICE_CONTROLS[control].device === true;
}
