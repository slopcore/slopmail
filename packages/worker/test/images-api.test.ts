import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { api, loginAs } from "./helpers";
import { resetAll } from "./seed";

let cookie: string;
beforeEach(async () => {
  await resetAll();
  await env.DB.exec("DELETE FROM image_allow");
  cookie = await loginAs();
});

const send = (method: string, path: string) => api(path, { method, cookie });
const list = async () => ((await (await send("GET", "/api/images/allow")).json()) as { addresses: { address: string }[] }).addresses.map((a) => a.address);

describe("image allow list", () => {
  it("requires a session", async () => {
    expect((await api("/api/images/allow")).status).toBe(401);
  });

  it("adds once, lowercased, and removes", async () => {
    expect((await send("PUT", "/api/images/allow/News%40Shop.com")).status).toBe(200);
    await send("PUT", "/api/images/allow/news%40shop.com");
    expect(await list()).toEqual(["news@shop.com"]);
    await send("DELETE", "/api/images/allow/NEWS%40shop.com");
    expect(await list()).toEqual([]);
  });

  it("rejects something that isn't an address", async () => {
    expect((await send("PUT", "/api/images/allow/nope")).status).toBe(400);
    expect(await list()).toEqual([]);
  });
});
