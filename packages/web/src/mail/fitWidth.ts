/** Smallest scale used. Email can be pinched up to 5x (useEmailTouch), so a message shrunk this far can still be read. */
const MIN_SCALE = 0.25;

/** Undoes fitWidth. The sanitizer drops the sender's <html> and <body> attributes, so these inline styles are only ours. */
export function clearFit(doc: Document): void {
  doc.documentElement.style.cssText = "";
  doc.body.style.cssText = "";
}

/** The height a message needs. Content can stick out below the body, whose own top margin then counts too. */
export function contentHeight(doc: Document): number {
  const root = doc.documentElement.getBoundingClientRect();
  return Math.max(root.height, doc.body.getBoundingClientRect().top - root.top + doc.body.scrollHeight);
}

/**
 * Shrinks a message that is wider than its frame until it fits, and returns the height it then needs.
 *
 * The body is scaled inside the frame instead of making the frame wider, so the sender's own media queries still
 * see the real screen width: mail with a phone layout keeps it. Safe to call again when the frame or content changes.
 */
export function fitWidth(doc: Document): number {
  const root = doc.documentElement;
  const body = doc.body;
  clearFit(doc);
  const available = root.clientWidth;
  if (!available || root.scrollWidth <= available) return Math.ceil(contentHeight(doc));

  const set = (el: HTMLElement, name: string, value: string) => el.style.setProperty(name, value, "important");
  // iPhones enlarge text in blocks wider than the screen, which would undo the shrinking and change the layout.
  set(root, "-webkit-text-size-adjust", "100%");
  set(root, "text-size-adjust", "100%");
  set(body, "box-sizing", "border-box");
  set(body, "min-width", "0");
  set(body, "max-width", "none");

  // Lay the message out as wide as its widest part, so everything else lines up with that. Widening can push
  // content out further (100% plus padding, say), so measure again, but not for ever.
  const widest = available / MIN_SCALE;
  let width = Math.min(root.scrollWidth, widest);
  for (let i = 0; i < 3; i++) {
    const { marginLeft, marginRight } = getComputedStyle(body);
    set(body, "width", `${width - (parseFloat(marginLeft) || 0) - (parseFloat(marginRight) || 0)}px`);
    const now = Math.min(root.scrollWidth, widest);
    if (now <= width) break;
    width = now;
  }

  const scale = available / width;
  const fitted = Math.ceil(contentHeight(doc) * scale);
  // Scale from the frame's corner, not the body's, so the margins shrink too.
  const at = body.getBoundingClientRect();
  const origin = root.getBoundingClientRect();
  set(body, "transform-origin", `${origin.left - at.left}px ${origin.top - at.top}px`);
  set(body, "transform", `scale(${scale})`);
  // A transform doesn't change the space the body takes up, which would leave a gap below the message.
  set(root, "height", `${fitted}px`);
  return fitted;
}
