<script setup lang="ts">
import { ref } from "vue";
import { isEmailLike, splitAddresses } from "../mail/compose";

const props = defineProps<{ label: string; modelValue: string[]; name: string }>();
const emit = defineEmits<{ "update:modelValue": [string[]] }>();
const text = ref("");

function commit() {
  const tokens = splitAddresses(text.value);
  if (!tokens.length) return;
  text.value = "";
  emit("update:modelValue", [...props.modelValue, ...tokens]);
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Enter") {
    if (text.value.trim()) {
      e.preventDefault();
      commit();
    }
  } else if (e.key === "Backspace" && !text.value && props.modelValue.length) {
    emit("update:modelValue", props.modelValue.slice(0, -1));
  }
}
function onInput() {
  if (/[\s,;]$/.test(text.value)) commit();
}
function remove(i: number) {
  emit("update:modelValue", props.modelValue.filter((_, j) => j !== i));
}
defineExpose({ commit });
</script>

<template>
  <div class="rcpt">
    <label :for="`rcpt-${name}`">{{ label }}</label>
    <div class="box">
      <span v-for="(a, i) in modelValue" :key="`${a}-${i}`" class="chip" :class="{ bad: !isEmailLike(a) }">
        {{ a }}
        <button type="button" :aria-label="`Remove ${a}`" @click="remove(i)">&times;</button>
      </span>
      <input
        :id="`rcpt-${name}`"
        v-model="text"
        :name="name"
        type="text"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        @keydown="onKey"
        @input="onInput"
        @blur="commit"
      />
    </div>
  </div>
</template>

<style scoped>
.rcpt { display: grid; grid-template-columns: 5rem minmax(0, 1fr); gap: 0.5rem; align-items: start; }
.rcpt > label { padding-block-start: 0.4rem; }
.box { display: flex; flex-wrap: wrap; gap: 0.25rem; align-items: center; border: 2px solid var(--border); padding: 0.25rem; background: var(--bg); min-block-size: var(--target-size); }
.box input { flex: 1 1 8rem; min-inline-size: 0; border: 0; padding: 0 0.25rem; background: transparent; }
.box input:focus-visible { outline: none; }
.box:focus-within { outline: 2px solid var(--focus); outline-offset: 1px; }
.chip { display: inline-flex; align-items: center; gap: 0.25rem; max-inline-size: 100%; border: 1px solid currentColor; color: var(--accent-2); padding: 0 0.25rem 0 0.5rem; overflow-wrap: anywhere; }
.chip.bad { border-color: var(--danger, red); }
.chip button { position: relative; flex: none; min-block-size: 1.5rem; min-inline-size: 1.5rem; padding: 0; background: none; border: 0; box-shadow: none; color: inherit; }
.chip button::after { content: ""; position: absolute; inset: calc((1.5rem - var(--target-size)) / 2); }
</style>
