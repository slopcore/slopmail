<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { ApiError } from "../api/client";
import {
  deletePasskey,
  logout,
  passkeyEnrollLink,
  passkeys as fetchPasskeys,
  removeAllowed,
  revokeSession,
  savePreferences,
  saveSpamSettings,
  sessions as fetchSessions,
  spamAllowList,
  spamSettings,
} from "../api/endpoints";
import type { AllowedSender, Passkey, SessionRow, SpamSettings } from "../api/types";
import { clearSession, getMe, setThreading, threading } from "../session";
import { assertPasskey } from "../auth/passkey";
import { imageAllowed, loadImageAllowed, stopLoadingImages } from "../mail/imageAllow";
import { liveSignals, notifyMailboxChanged } from "../mail/events";
import { disablePush, enablePush, pushState, type PushState } from "../push/subscribe";
import NavIcon, { type NavIconName } from "../components/NavIcon.vue";
import SpamKnowledge from "../components/SpamKnowledge.vue";
import AddressesView from "./AddressesView.vue";
import TagsView from "./TagsView.vue";
import UpdatePanel from "../components/UpdatePanel.vue";
import AgentsPanel from "../components/AgentsPanel.vue";
import UsagePanel from "../components/UsagePanel.vue";
import DomainPanel from "../components/DomainPanel.vue";
import { badgeSupported, refreshBadge } from "../push/badge";
import { clearOutbox } from "../mail/outbox";
import { setTheme, theme, type Theme } from "../theme";
import { update } from "../update/state";

const themes: { value: Theme; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const router = useRouter();
const route = useRoute();

// Sections are links with a hash (not ARIA tabs): each has its own address, e.g. /settings#updates.
// They are grouped so the list stays easy to scan as it grows.
const groups: { label: string; sections: { id: string; label: string; hint: string; icon: NavIconName }[] }[] = [
  {
    label: "Mail",
    sections: [
      { id: "general", label: "General", hint: "Theme, threads, images, notifications", icon: "general" },
      { id: "addresses", label: "Addresses", hint: "Addresses mail arrives at, and their rules", icon: "addresses" },
      { id: "tags", label: "Tags", hint: "Tags and who gets tagged", icon: "tags" },
      { id: "spam", label: "Spam", hint: "Spam check and allowed senders", icon: "spam" },
    ],
  },
  {
    label: "Security",
    sections: [
      { id: "account", label: "Account", hint: "Passkeys, signed-in devices, sign out", icon: "account" },
      { id: "agents", label: "Agents", hint: "AI agents that can use your mail", icon: "agents" },
    ],
  },
  {
    label: "This install",
    sections: [
      { id: "domain", label: "Domain", hint: "DNS and email routing checks", icon: "domain" },
      { id: "usage", label: "Usage", hint: "How much of the free plan is used", icon: "usage" },
      { id: "updates", label: "Updates", hint: "Version and app updates", icon: "updates" },
    ],
  },
];
const sections = groups.flatMap((g) => g.sections);
const picked = computed(() => sections.find((s) => `#${s.id}` === route.hash)?.id ?? null);
// With no section in the address, a wide screen shows General beside the list; a narrow one shows only the list.
const section = computed(() => picked.value ?? "general");

// Wide enough (in rem, so it follows the text size) for the list beside the section; narrower, the list is a page
// of its own and each section opens from it, with a way back.
const SPLIT_REM = 42;
const root = ref<HTMLElement | null>(null);
const split = ref(false);
let resize: ResizeObserver | null = null;
// Measured on the parent: this page caps its own width.
const box = () => root.value?.parentElement ?? root.value;
function measure() {
  const el = box();
  if (!el) return;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  split.value = el.clientWidth >= SPLIT_REM * rem;
}
onMounted(() => {
  measure();
  const el = box();
  if (typeof ResizeObserver !== "undefined" && el) {
    resize = new ResizeObserver(measure);
    resize.observe(el);
  }
});
onBeforeUnmount(() => resize?.disconnect());
const showList = computed(() => split.value || !picked.value);
const showSection = computed(() => split.value || Boolean(picked.value));

const linkTo = (id: string) => ({ path: "/settings", hash: `#${id}` });
// From the list page a section is pushed, so the browser's back (and iOS's swipe) returns to the list. Moving
// between sections beside the list replaces, so back leaves Settings instead of stepping through every section.
function open(e: MouseEvent, id: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  if (picked.value === id) return;
  void (route.hash ? router.replace(linkTo(id)) : router.push(linkTo(id)));
}
function backToList() {
  if (router.options.history.state.back === "/settings") router.back();
  else void router.replace("/settings");
}

// Narrow, a section opens at the top of the page rather than wherever the list was scrolled to.
watch(picked, async () => {
  if (split.value) return;
  await nextTick();
  root.value?.scrollIntoView?.({ block: "start" });
});
const passkeyList = ref<Passkey[]>([]);
const sessionList = ref<SessionRow[]>([]);
const passkeyError = ref("");
const enrollLink = ref<{ url: string; expiresAt: number } | null>(null);
const enrollBusy = ref(false);
const enrollCopied = ref(false);
const sessionError = ref("");
const pushError = ref("");
const push = ref<PushState>("unsupported");
const vapid = ref("");
const version = ref("");
const busy = ref(false);
const badges = badgeSupported();
const spam = ref<SpamSettings | null>(null);
const allowed = ref<AllowedSender[]>([]);
const spamError = ref("");
const displayError = ref("");
const imagesError = ref("");
const thresholdPct = ref(80);

const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const when = (ms: number | null) => (ms ? fmt.format(new Date(ms)) : "never");

async function toLogin() {
  if (router.currentRoute.value.path === "/login") return;
  clearSession();
  await router.push("/login");
}

async function blockImages(address: string) {
  imagesError.value = "";
  try {
    await stopLoadingImages(address);
  } catch {
    imagesError.value = "Could not remove the address.";
  }
}

onMounted(async () => {
  void loadImageAllowed().catch(() => (imagesError.value = "Could not load the list."));
  // Push state may be slow or never settle; it must not hold up the rest of the page.
  void pushState().then((v) => (push.value = v), () => {});
  const [p, s, m, sp, al] = await Promise.allSettled([fetchPasskeys(), fetchSessions(), getMe(), spamSettings(), spamAllowList()]);
  if (sp.status === "fulfilled") {
    spam.value = sp.value;
    thresholdPct.value = Math.round(sp.value.threshold * 100);
  } else spamError.value = "Could not load spam settings.";
  if (al.status === "fulfilled") allowed.value = al.value.addresses;
  else spamError.value = "Could not load spam settings.";
  if (p.status === "fulfilled") passkeyList.value = p.value.passkeys;
  else passkeyError.value = "Could not load passkeys.";
  if (s.status === "fulfilled") sessionList.value = s.value.sessions;
  else sessionError.value = "Could not load sessions.";
  if (m.status === "fulfilled") {
    version.value = m.value.version;
    vapid.value = m.value.vapidPublicKey;
  }
});

// Another device changed spam settings, passkeys or sessions: show the new state without a reload.
watch(liveSignals.spam, async () => {
  try {
    spam.value = await spamSettings();
    thresholdPct.value = Math.round(spam.value.threshold * 100);
  } catch {
    // keep what is shown
  }
  await reloadAllowed();
});
watch(liveSignals.account, async () => {
  const [p, s] = await Promise.allSettled([fetchPasskeys(), fetchSessions()]);
  if (p.status === "fulfilled") passkeyList.value = p.value.passkeys;
  if (s.status === "fulfilled") sessionList.value = s.value.sessions;
});

/** Push cleanup needs a valid session, so it runs first. Best effort: the server prunes dead endpoints. */
async function dropPush() {
  try {
    await disablePush();
  } catch {
    // ignore
  }
}

/** After push was dropped but the session-ending request failed, show the real state again. */
async function refreshPush() {
  try {
    push.value = await pushState();
  } catch {
    // keep the last known state
  }
}

async function makeEnrollLink() {
  passkeyError.value = "";
  enrollCopied.value = false;
  enrollBusy.value = true;
  try {
    // Asked straight from the click: the browser needs the user's gesture.
    const confirmed = await assertPasskey();
    if (!confirmed.ok) {
      passkeyError.value =
        confirmed.reason === "cancelled" ? "Making a setup link needs a passkey to confirm it." : "Could not make a setup link.";
      return;
    }
    const r = await passkeyEnrollLink(confirmed.proof);
    enrollLink.value = { url: `${location.origin}/enroll#${r.token}`, expiresAt: r.expiresAt };
  } catch {
    passkeyError.value = "Could not make a setup link.";
  } finally {
    enrollBusy.value = false;
  }
}

async function copyEnrollLink() {
  if (!enrollLink.value) return;
  try {
    await navigator.clipboard.writeText(enrollLink.value.url);
    enrollCopied.value = true;
  } catch {
    passkeyError.value = "Could not copy the link. Select it and copy it yourself.";
  }
}

async function removePasskey(p: Passkey) {
  passkeyError.value = "";
  // Checked here as well as on the server, so nobody is asked for a passkey only to be told no.
  if (passkeyList.value.length <= 1) {
    passkeyError.value = "You can't remove your last passkey";
    return;
  }
  // Asked first, straight from the click: the browser needs the user's gesture, and a cancel must change nothing.
  const confirmed = await assertPasskey();
  if (!confirmed.ok) {
    passkeyError.value =
      confirmed.reason === "cancelled" ? "Removing a passkey needs a passkey to confirm it." : "Could not remove the passkey.";
    return;
  }
  // Deleting the passkey behind this session ends it, so unsubscribe push while the session is still valid.
  const endsSession = sessionList.value.some((x) => x.current && x.passkey_id === p.id);
  if (endsSession) await dropPush();
  try {
    await deletePasskey(p.id, confirmed.proof);
    passkeyList.value = passkeyList.value.filter((x) => x.id !== p.id);
  } catch (e) {
    passkeyError.value =
      e instanceof ApiError && e.status === 409 ? "You can't remove your last passkey" : "Could not remove the passkey.";
    if (endsSession) await refreshPush();
    return;
  }
  // The Worker also deletes that passkey's sessions, so the list may be stale.
  try {
    const r = await fetchSessions();
    sessionList.value = r.sessions;
    if (!r.sessions.some((x) => x.current)) {
      await dropPush(); // session already gone: at least drops the browser-side subscription
      await toLogin();
    }
  } catch (e) {
    // A 401 is handled globally (clearSession + /login?next=).
    if (!(e instanceof ApiError && e.status === 401)) sessionError.value = "Could not load sessions.";
  }
}
async function revoke(s: SessionRow) {
  sessionError.value = "";
  if (s.current) await dropPush();
  try {
    await revokeSession(s.id_hash);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) {
      sessionError.value = "Could not revoke the session.";
      if (s.current) await refreshPush();
      return;
    }
  }
  if (s.current) await toLogin();
  else sessionList.value = sessionList.value.filter((x) => x.id_hash !== s.id_hash);
}

async function signOut() {
  busy.value = true;
  // Needs the session, so it must happen before logout(). Best effort even if the state is unknown.
  await dropPush();
  try {
    await logout();
  } catch {
    // logout() clears client state regardless; leave for the login page
  }
  // Unsent mail doesn't outlive signing out on this device (an expired session keeps it for after sign-in).
  await clearOutbox();
  await toLogin();
}

async function onThreadingToggle(e: Event) {
  const box = e.target as HTMLInputElement;
  const next = box.checked;
  displayError.value = "";
  try {
    const r = await savePreferences({ threading: next });
    setThreading(r.threading);
    notifyMailboxChanged();
  } catch {
    displayError.value = "Could not save display settings.";
    box.checked = threading.value;
  }
}

async function saveSpam(patch: { enabled?: boolean; threshold?: number }) {
  spamError.value = "";
  try {
    spam.value = await saveSpamSettings(patch);
    thresholdPct.value = Math.round(spam.value.threshold * 100);
  } catch {
    spamError.value = "Could not save spam settings.";
    if (spam.value) thresholdPct.value = Math.round(spam.value.threshold * 100);
  }
}
async function onSpamToggle(e: Event) {
  const box = e.target as HTMLInputElement;
  await saveSpam({ enabled: box.checked });
  // :checked won't repaint when the saved value did not change (a failed save), so put the box back by hand.
  if (spam.value) box.checked = spam.value.enabled;
}
const onThreshold = (e: Event) => void saveSpam({ threshold: Number((e.target as HTMLInputElement).value) / 100 });

async function reloadAllowed() {
  try {
    allowed.value = (await spamAllowList()).addresses;
  } catch {
    spamError.value = "Could not load spam settings.";
  }
}

async function unallow(address: string) {
  spamError.value = "";
  try {
    await removeAllowed(address);
    allowed.value = allowed.value.filter((x) => x.address !== address);
  } catch {
    spamError.value = "Could not remove the address.";
  }
}

async function togglePush() {
  pushError.value = "";
  busy.value = true;
  try {
    push.value = push.value === "on" ? await disablePush() : await enablePush(vapid.value);
    // iOS and Safari only show the icon badge once notifications are allowed.
    if (push.value === "on") void refreshBadge();
  } catch {
    pushError.value = "Could not change notification settings.";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main ref="root" class="settings-view" :class="{ split, 'in-section': !split && picked }">
    <h1 :class="{ 'sr-only': !showList }">Settings</h1>
    <a v-if="!showList" href="/settings" class="back" @click.prevent="backToList"><NavIcon name="back" />Settings</a>

    <nav v-show="showList" class="sections" aria-label="Settings sections">
      <template v-for="g in groups" :key="g.label">
        <h2 class="group" :id="`sg-${g.label}`">{{ g.label }}</h2>
        <ul :aria-labelledby="`sg-${g.label}`">
          <li v-for="s in g.sections" :key="s.id">
            <a :href="`/settings#${s.id}`" :aria-current="split && section === s.id ? 'page' : undefined" @click="open($event, s.id)">
              <NavIcon :name="s.icon" />
              <span class="label">
                <span class="title">{{ s.label }}</span>
                <span v-if="s.id === 'updates' && update.status?.updateAvailable" class="badge">New</span>
                <span v-if="!split" class="hint">{{ s.hint }}</span>
              </span>
              <NavIcon v-if="!split" name="chevron" class="chevron" />
            </a>
          </li>
        </ul>
      </template>
    </nav>

    <div v-show="showSection" class="content">
      <div v-show="section === 'general'" data-section="general">
        <section aria-labelledby="s-ap">
          <h2 id="s-ap">Appearance</h2>
          <fieldset class="themes">
            <legend>Theme</legend>
            <label v-for="t in themes" :key="t.value">
              <input type="radio" name="theme" :value="t.value" :checked="theme === t.value" @change="setTheme(t.value)" />
              {{ t.label }}
            </label>
          </fieldset>
          <p class="meta">System follows your device's light or dark setting. Saved on this device only.</p>
        </section>

        <section aria-labelledby="s-di">
          <h2 id="s-di">Display</h2>
          <p v-if="displayError" role="alert" class="error">{{ displayError }}</p>
          <label>
            <input type="checkbox" :checked="threading" @change="onThreadingToggle" />
            Group messages into threads
          </label>
          <p class="meta">Applies across all your devices.</p>
        </section>

        <section aria-labelledby="s-im">
          <h2 id="s-im">Remote images</h2>
          <p class="meta">Blocked unless you load them, because they can tell a sender you opened the message. These senders' images always load, except in spam or mail that doesn't pass authentication.</p>
          <p v-if="imagesError" role="alert" class="error">{{ imagesError }}</p>
          <p v-else-if="!imageAllowed.length" class="meta">No senders yet.</p>
          <ul class="list">
            <li v-for="a in imageAllowed" :key="a">
              <span class="name">{{ a }}</span>
              <button type="button" class="quiet danger" :aria-label="`Stop loading images from ${a}`" @click="blockImages(a)">Remove</button>
            </li>
          </ul>
        </section>

        <section aria-labelledby="s-no">
          <h2 id="s-no">Notifications</h2>
          <p v-if="push === 'unsupported'">Push notifications aren't supported in this browser.</p>
          <p v-else-if="push === 'needs-install'">Install this app to your home screen to enable notifications.</p>
          <p v-else-if="push === 'denied'">Notifications are blocked. Allow them in your browser settings.</p>
          <button v-else type="button" :disabled="busy || (push !== 'on' && !vapid)" @click="togglePush">{{ push === "on" ? "Turn off notifications" : "Turn on notifications" }}</button>
          <p v-if="pushError" role="alert" class="error">{{ pushError }}</p>
          <p v-if="badges" class="meta">
            The app icon shows how many unread messages are in your inbox.<template v-if="push !== 'on'"> On iPhone, iPad and Safari this needs notifications turned on.</template>
          </p>
        </section>
      </div>
      <AddressesView v-if="section === 'addresses'" data-section="addresses" />
      <TagsView v-if="section === 'tags'" data-section="tags" />
      <div v-show="section === 'account'" data-section="account">
        <section aria-labelledby="s-pk">
          <h2 id="s-pk">Passkeys</h2>
          <p v-if="passkeyError" role="alert" class="error">{{ passkeyError }}</p>
          <ul class="list">
            <li v-for="p in passkeyList" :key="p.id">
              <span class="name">{{ p.name || "Unnamed passkey" }}</span>
              <span class="meta">Added {{ when(p.created_at) }} · Last used {{ when(p.last_used_at) }}</span>
              <button type="button" class="quiet danger icon-btn" :aria-label="`Delete passkey ${p.name || p.id}`" title="Delete passkey" @click="removePasskey(p)"><NavIcon name="trash" /></button>
            </li>
          </ul>
          <div class="enroll-link">
            <button type="button" :disabled="enrollBusy" @click="makeEnrollLink">Add a passkey on another device</button>
            <template v-if="enrollLink">
              <p class="meta">Open this link on the new device. It works once and expires at {{ when(enrollLink.expiresAt) }}. Anyone with it can add a passkey, so only send it to yourself.</p>
              <div class="link-row">
                <input type="text" readonly aria-label="Passkey setup link" :value="enrollLink.url" @focus="($event.target as HTMLInputElement).select()" />
                <button type="button" @click="copyEnrollLink">{{ enrollCopied ? "Copied" : "Copy" }}</button>
              </div>
            </template>
          </div>
        </section>

        <section aria-labelledby="s-se">
          <h2 id="s-se">Sessions</h2>
          <p v-if="sessionError" role="alert" class="error">{{ sessionError }}</p>
          <ul class="list">
            <li v-for="s in sessionList" :key="s.id_hash">
              <span class="name">{{ s.user_agent || "Unknown device" }}<strong v-if="s.current"> (this device)</strong></span>
              <span class="meta"><template v-if="s.passkey_name">Passkey “{{ s.passkey_name }}” · </template>Signed in {{ when(s.created_at) }} · Expires {{ when(s.expires_at) }}</span>
              <button type="button" class="quiet danger icon-btn" :aria-label="`Revoke session ${s.user_agent || s.id_hash}`" :title="s.current ? 'Sign out here' : 'Revoke'" @click="revoke(s)"><NavIcon name="sign-out" /></button>
            </li>
          </ul>
        </section>

        <section aria-labelledby="s-ac">
          <h2 id="s-ac">Account</h2>
          <button type="button" :disabled="busy" @click="signOut">Sign out</button>
        </section>
      </div>
      <div v-show="section === 'spam'" data-section="spam">
        <section aria-labelledby="s-sp">
          <h2 id="s-sp">Spam</h2>
          <p v-if="spamError" role="alert" class="error">{{ spamError }}</p>
          <template v-if="spam">
            <label>
              <input type="checkbox" :checked="spam.enabled" :disabled="!spam.available" @change="onSpamToggle" />
              Check mail for spam
            </label>
            <p v-if="!spam.available" class="meta">Spam checking needs the AI binding: run npx slopmail to update this install.</p>
            <label class="threshold">
              Spam threshold: {{ thresholdPct }}%
              <input v-model.number="thresholdPct" type="range" min="50" max="99" step="1" @change="onThreshold" />
            </label>
            <p class="meta">Unknown senders' mail is sent to Cloudflare Workers AI (Clef) to check. Cloudflare keeps no copy. The free plan covers about 2,000 emails a day.</p>
            <h3>Always allowed</h3>
            <p v-if="!allowed.length" class="meta">No allowed senders yet.</p>
            <ul class="list">
              <li v-for="a in allowed" :key="a.address">
                <span class="name">{{ a.address }}</span>
                <button type="button" class="quiet danger" :aria-label="`Remove ${a.address}`" @click="unallow(a.address)">Remove</button>
              </li>
            </ul>
          </template>
        </section>
        <!-- Mounted only when opened: it loads its own lists. -->
        <SpamKnowledge v-if="section === 'spam'" @allowed="reloadAllowed" />
      </div>
      <!-- Mounted only when opened: each looks things up when shown. -->
      <AgentsPanel v-if="section === 'agents'" data-section="agents" />
      <DomainPanel v-if="section === 'domain'" data-section="domain" />
      <UsagePanel v-if="section === 'usage'" data-section="usage" />
      <div v-show="section === 'updates'" data-section="updates">
        <UpdatePanel :server-version="version" />
      </div>
    </div>
  </main>
</template>

<style scoped>
.settings-view { padding: 0.75rem var(--space); max-inline-size: 40rem; inline-size: 100%; }
h1 { margin-block: 0.25rem 0; }
.back { display: inline-flex; align-items: center; gap: 0.5rem; min-block-size: max(2.5rem, var(--target-size)); padding-inline-end: 0.5rem; font-family: var(--font-pixel); font-size: var(--pixel-size); letter-spacing: 0.04em; line-height: 1.6; text-transform: uppercase; text-decoration: none; }
.back:hover { color: var(--accent); }

/* The list of sections: a page of grouped rows when narrow, a sidebar when split. */
.sections ul { list-style: none; padding: 0; margin: 0; }
/* Group names are labels, not links: plain small caps with a rule, so they don't read as one more pixel-font row. */
.sections .group { display: flex; align-items: center; gap: 0.5rem; margin-block: 1.5rem 0.5rem; color: var(--text-muted); font-family: var(--font-mono); font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.12em; line-height: 1.4; text-transform: uppercase; text-shadow: none; }
.sections .group::after { content: ""; flex: 1; border-block-start: 1px solid var(--border); }
.sections .group:first-child { margin-block-start: 1rem; }
.sections a { display: flex; align-items: center; gap: 0.75rem; min-block-size: max(3rem, var(--target-size)); padding: 0.625rem 0.75rem; color: var(--text); text-decoration: none; overflow-wrap: normal; }
.sections a:hover { background: var(--surface-2); }
.sections a:focus-visible { outline-offset: -2px; }
.label { flex: 1; min-inline-size: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 0.125rem 0.5rem; }
.title { min-inline-size: 0; }
.hint { flex-basis: 100%; min-inline-size: 0; overflow-wrap: anywhere; }
.title { font-family: var(--font-pixel); font-size: var(--pixel-size); line-height: 1.6; letter-spacing: 0.04em; text-transform: uppercase; }
.hint { color: var(--text-muted); font-size: 0.85rem; line-height: 1.4; }
.chevron { color: var(--text-muted); }
/* At Accessibility text sizes a row keeps just its name, so words like "Addresses" fit whole; past that they may break. */
.sections { container: sections / inline-size; }
@container sections (inline-size < 13rem) {
  .sections a { gap: 0.25rem; padding-inline: 0.375rem 0.25rem; }
  .sections a > .nav-icon:first-child,
  .hint { display: none; }
  /* Pixel-font words broken mid-way are unreadable: past this the name stops growing with the text size. */
  .title { font-size: min(var(--pixel-size), 7cqi); }
}
.title { overflow-wrap: anywhere; }
.badge { flex: none; padding: 0.125rem 0.375rem; background: var(--accent); color: var(--on-accent); font-family: var(--font-pixel); font-size: 0.5rem; line-height: 1.6; text-transform: uppercase; }
.settings-view:not(.split) .sections ul { border: 2px solid var(--border); background: var(--surface); }
.settings-view:not(.split) .sections li + li { border-block-start: 1px solid var(--border); }
:dir(rtl) .chevron,
:dir(rtl) .back :deep(.nav-icon) { scale: -1 1; }

.split { display: grid; grid-template-columns: 12rem minmax(0, 1fr); column-gap: 2rem; align-items: start; max-inline-size: 56rem; }
.split h1 { grid-column: 1 / -1; }
.split .sections { position: sticky; inset-block-start: 0; padding-block-end: 1rem; }
.split .sections .group { margin-block: 1.25rem 0.25rem; padding-inline: 0.5rem 0; }
.split .sections .group:first-child { margin-block-start: 0.5rem; }
.split .sections a { min-block-size: var(--target-size); padding: 0.375rem 0.5rem; color: var(--text-muted); }
.split .sections a:hover { color: var(--text); }
.split .sections a[aria-current] { color: var(--text); background: var(--surface-2); box-shadow: inset 3px 0 0 var(--accent); }
.split .content { max-inline-size: 40rem; }
section { padding-block: 1.25rem; }
section + section { border-block-start: 2px solid var(--border); }
section :deep(h2) { margin-block: 0 0.75rem; }
section > :deep(:last-child) { margin-block-end: 0; }
h3 { font-size: 0.9375rem; margin-block: 1rem 0.25rem; }
.list { list-style: none; padding: 0; }
.list { margin-block: 0; }
.list li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 0.75rem; align-items: center; padding: 0.5rem 0; justify-items: start; }
.list li + li { border-block-start: 1px solid var(--border); }
.list li > span { grid-column: 1; }
.list button { grid-column: 2; grid-row: 1 / span 2; justify-self: end; }
.name { overflow-wrap: anywhere; }
.meta { color: var(--text-muted); font-size: 0.85rem; }
.threshold { display: grid; gap: 0.25rem; margin-block: 0.5rem; }
.error { color: var(--danger); }
.enroll-link { margin-block-start: 0.75rem; }
.link-row { display: flex; gap: 0.5rem; align-items: center; }
.link-row input { flex: 1; min-inline-size: 0; }
.themes { border: 0; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; }
.themes legend { padding: 0; margin-block-end: 0.25rem; }
</style>
