import { ref } from "vue";

/** One-shot status message shown by AppShell (role=status), e.g. after sending. */
export const notice = ref<string | null>(null);
