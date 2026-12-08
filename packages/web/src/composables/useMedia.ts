import { onBeforeUnmount, ref, type Ref } from "vue";

/** Reactive matchMedia (false where matchMedia is missing, e.g. some test DOMs). */
export function useMedia(query: string): Ref<boolean> {
  const mql = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
  const matches = ref(mql?.matches ?? false);
  const onChange = (e: MediaQueryListEvent) => (matches.value = e.matches);
  mql?.addEventListener?.("change", onChange);
  onBeforeUnmount(() => mql?.removeEventListener?.("change", onChange));
  return matches;
}
