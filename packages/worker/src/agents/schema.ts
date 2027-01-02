/** The bit of JSON Schema the tools use, so one definition both describes a tool's input and checks it. */
export type Prop = { description: string } & (
  | { type: "string"; enum?: readonly string[]; maxLength?: number }
  | { type: "boolean" }
  | { type: "integer"; minimum: number; maximum: number }
  | { type: "array"; items: { type: "string" }; maxItems: number }
);
export interface InputSchema {
  type: "object";
  properties: Record<string, Prop>;
  required?: readonly string[];
  additionalProperties: false;
}

/** What is wrong with the arguments, in words an agent can act on, or null. */
export function checkInput(schema: InputSchema, args: Record<string, unknown>): string | null {
  for (const k of schema.required ?? []) if (args[k] === undefined) return `${k} is required`;
  for (const [k, v] of Object.entries(args)) {
    const p = Object.hasOwn(schema.properties, k) ? schema.properties[k] : undefined;
    if (!p) return `unknown argument ${k.slice(0, 40)}; expected ${Object.keys(schema.properties).join(", ") || "none"}`;
    if (p.type === "string") {
      if (typeof v !== "string") return `${k} must be a string`;
      if (p.enum && !p.enum.includes(v)) return `${k} must be one of ${p.enum.join(", ")}`;
      if (p.maxLength !== undefined && v.length > p.maxLength) return `${k} is longer than ${p.maxLength} characters`;
    } else if (p.type === "boolean") {
      if (typeof v !== "boolean") return `${k} must be true or false`;
    } else if (p.type === "integer") {
      if (!Number.isInteger(v) || (v as number) < p.minimum || (v as number) > p.maximum) return `${k} must be a whole number from ${p.minimum} to ${p.maximum}`;
    } else if (!Array.isArray(v) || v.length > p.maxItems || !v.every((x) => typeof x === "string" && x.length > 0)) {
      return `${k} must be a list of at most ${p.maxItems} strings`;
    }
  }
  return null;
}
