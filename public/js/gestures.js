/**
 * Swipe left and right to move through the app's own history.
 *
 * Right is back, left is forward — the gesture every other app on the phone already has, and
 * the reason this file exists is that adding it naively breaks three things at once.
 *
 * IT MUST NOT FIGHT THE SYSTEM GESTURE. Android's back gesture and iOS's interactive back both
 * live in a narrow band at the very edge of the screen. A handler that starts there is racing
 * the operating system for the same swipe, and the operating system wins in a way the family
 * experiences as "sometimes it goes back twice". So anything starting within `EDGE` px of
 * either side is not ours: we never look at it and we never call preventDefault on it. The
 * cost is that the app's own swipe has to start away from the rim, which is where a thumb
 * naturally lands anyway.
 *
 * IT MUST NOT EAT A HORIZONTAL DRAG SOMETHING ELSE OWNS. The deck flings its cards sideways,
 * the notification cards swipe away, the map pans in every direction, and two rows of chips
 * scroll horizontally. Each of those is a horizontal drag that means something already. The
 * gesture bails if it began inside any of them — by class for the ones that handle their own
 * pointers, and by measurement for anything that actually scrolls sideways, so a container
 * added later is covered without being listed here.
 *
 * ON THE DECK IT IS OFF ENTIRELY, and that is stronger than the rule above. A screen with a
 * card on it has already taught the family what a sideways swipe means there, and a second
 * meaning a few centimetres to the left of the card is not a feature, it is a coin toss. So
 * the whole screen is the card's for as long as a card is on it. Detected by looking for one
 * rather than by naming the route, so a deck that turns up on another screen is covered too.
 *
 * AND IT MUST NOT STEAL A VERTICAL SCROLL. Reading a detail sheet is a long vertical drag with
 * a little sideways wobble in it. The direction lock is decided once, on the first few pixels
 * of movement, and never revisited: past `SLOP` the gesture is either ours or the page's for
 * the rest of its life.
 */

/**
 * How wide the untouchable rim is, in CSS pixels.
 *
 * Android reserves 24–48dp per side for its back gesture and iOS about 20pt. 40 covers both
 * with room to spare; erring wide costs a strip of screen nobody swipes from and erring narrow
 * costs a gesture that fires twice.
 */
const EDGE = 40;

/** Movement before the direction is decided. Below this the gesture is still ambiguous. */
const SLOP = 12;

/** How far it has to travel to count as a navigation rather than a nudge. */
const TRIGGER = 72;

/** How far the page follows the thumb. A fraction, so it reads as resistance, not as a drag. */
const DAMPING = 0.28;

/** Widgets that own their own horizontal drag. */
const OWNS_HORIZONTAL = ".deck-card, .notif, .maplibregl-map, input[type=range]";

/**
 * Does the gesture start inside something that scrolls sideways?
 *
 * Measured rather than listed. `.chips` and the mode bar are the two today, but the honest
 * test is "this box has more content than fits and is allowed to scroll", which stays true for
 * whatever gets added next.
 */
function insideHorizontalScroller(el, stop) {
  for (let n = el; n && n !== stop; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 2) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === "auto" || ox === "scroll") return true;
    }
  }
  return false;
}

/**
 * Install the gesture once, on the shell.
 *
 * Bound to `document` rather than to the view, because `render()` replaces the view element on
 * every navigation and a listener on it would be thrown away with the page it was watching.
 */
export function installSwipeNav(ctx) {
  let startX = 0;
  let startY = 0;
  let dx = 0;
  /** `null` while undecided, then `true` if the gesture is ours and `false` if it never was. */
  let mine = null;
  let page = null;

  const release = (settled) => {
    if (page) {
      page.style.transition = settled ? "transform 180ms cubic-bezier(.3,.7,.3,1)" : "";
      page.style.transform = "";
    }
    page = null;
    mine = null;
    dx = 0;
  };

  document.addEventListener("touchstart", (e) => {
    release(false);
    // Pinch-to-zoom on the map, and any other two-fingered thing.
    if (e.touches.length !== 1) { mine = false; return; }

    const t = e.touches[0];
    const w = window.innerWidth;
    if (t.clientX < EDGE || t.clientX > w - EDGE) { mine = false; return; }

    const target = e.target;
    if (target.closest?.(OWNS_HORIZONTAL)) { mine = false; return; }
    // A sheet or a screen is its own surface with its own dismissal; swiping inside one should
    // not navigate the page underneath it.
    if (target.closest?.("#sheet-root > *, #screen-root > *")) { mine = false; return; }

    const shell = document.getElementById("view");
    if (!shell || !shell.contains(target)) { mine = false; return; }
    // The deck owns every sideways swipe on its own screen, not just the ones that land on
    // the card. See the note at the top: two meanings for one gesture is a coin toss.
    if (shell.querySelector(".deck-card")) { mine = false; return; }
    if (insideHorizontalScroller(target, shell)) { mine = false; return; }

    startX = t.clientX;
    startY = t.clientY;
    page = shell;
  }, { passive: true });

  // Not passive: once the gesture is ours it has to stop the page scrolling under it.
  document.addEventListener("touchmove", (e) => {
    if (mine === false || !page || e.touches.length !== 1) return;
    const t = e.touches[0];
    dx = t.clientX - startX;
    const dy = t.clientY - startY;

    if (mine === null) {
      if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
      // Decided once, on the first few pixels, and never revisited. A shallower angle than 2:1
      // let a read of a long sheet drift into a navigation.
      mine = Math.abs(dx) > Math.abs(dy) * 2;
      if (!mine) { page = null; return; }
    }

    e.preventDefault();
    page.style.transition = "";
    page.style.transform = `translateX(${dx * DAMPING}px)`;
  }, { passive: false });

  const end = () => {
    const travelled = dx;
    const acted = mine === true;
    release(true);
    if (!acted || Math.abs(travelled) < TRIGGER) return;
    // Right is back, matching every browser and both phone platforms. Left asks the browser to
    // go forward; with nothing ahead it is a no-op, which is the correct thing for it to be.
    if (travelled > 0) ctx.back();
    else window.history.forward();
  };

  document.addEventListener("touchend", end, { passive: true });
  document.addEventListener("touchcancel", () => release(true), { passive: true });
}
