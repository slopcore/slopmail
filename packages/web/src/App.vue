<script setup lang="ts">
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import AppShell from "./components/AppShell.vue";

const route = useRoute();
const router = useRouter();

// Until the first navigation (and its sign-in check) finishes, the route is vue-router's empty start
// location, which isn't marked public, so the app shell would flash before a signed-out visitor is sent
// to /login. Render nothing until we know which screen to show.
const ready = ref(false);
void router.isReady().finally(() => {
  ready.value = true;
});
</script>

<template>
  <template v-if="ready">
    <router-view v-if="route.meta.public || route.meta.bare" />
    <AppShell v-else><router-view /></AppShell>
  </template>
</template>
