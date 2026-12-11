import { onBeforeUnmount, onMounted, ref, type Ref } from "vue";

// One observer shared by every caller, so a mailbox list of hundreds of rows costs one IntersectionObserver.
let observer: IntersectionObserver | undefined;
const callbacks = new WeakMap<Element, (on: boolean) => void>();

function shared(): IntersectionObserver | undefined {
  if (typeof IntersectionObserver === "undefined") return undefined;
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) callbacks.get(e.target)?.(e.isIntersecting);
  });
  return observer;
}

/** Whether the element is on screen. Without IntersectionObserver it reports true. */
export function useOnScreen(el: Ref<Element | null>): Ref<boolean> {
  const on = ref(false);
  let watched: Element | null = null;
  onMounted(() => {
    const io = shared();
    watched = el.value;
    if (!io || !watched) {
      on.value = true;
      return;
    }
    callbacks.set(watched, (v) => (on.value = v));
    io.observe(watched);
  });
  onBeforeUnmount(() => {
    if (!watched) return;
    observer?.unobserve(watched);
    callbacks.delete(watched);
  });
  return on;
}
