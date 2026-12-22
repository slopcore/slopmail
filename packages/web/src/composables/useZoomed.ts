import { onBeforeUnmount, ref, type Ref } from "vue";

/** Whether the page is pinched larger than normal (with a little slack for rounding). */
export function isZoomed(): boolean {
  return (window.visualViewport?.scale ?? 1) > 1.01;
}

/** Reactive isZoomed. */
export function useZoomed(): Ref<boolean> {
  const zoomed = ref(isZoomed());
  const update = () => (zoomed.value = isZoomed());
  window.visualViewport?.addEventListener("resize", update);
  onBeforeUnmount(() => window.visualViewport?.removeEventListener("resize", update));
  return zoomed;
}
