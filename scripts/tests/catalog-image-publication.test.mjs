import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishCatalogImages } from "../catalog-image-publication.mjs";

// No network, secrets, database, or live Git repository needed.
const hook = "https://api.vercel.com/v1/integrations/deploy/prj_test/fixture";
const body = Buffer.alloc(268, 9);
const webp = (data = body) => new Response(data, { headers: { "content-type": "image/webp" } });
const status = (code) => new Response(null, { status: code });

async function setup(t, count = 2) {
  const dir = await mkdtemp(join(tmpdir(), "ordstats-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "test.webp");
  await writeFile(filePath, body);
  const images = Array.from({ length: count }, (_, n) => {
    const slug = ["ordok", "wizardz"][n] ?? "known-" + n;
    return { rank: n + 1, slug, filePath, publicUrl: `/collection-images/${slug}.webp` };
  });
  const urls = new Map(images.map((image) => [image.slug, image.publicUrl]));
  urls.set("ordok", null);
  urls.set("wizardz", "/old.webp");
  const calls = { reads: 0, writes: [], probes: [], hooks: 0, ms: 0 };
  const db = {
    from(table) {
      assert.equal(table, "collections");
      return {
        select(columns) {
          assert.equal(columns, "slug,image_url");
          return { in(key, slugs) {
            assert.equal(key, "slug");
            calls.reads++;
            return { data: slugs.filter(s => urls.has(s))
              .map(slug => ({ slug, image_url: urls.get(slug) })) };
          } };
        },
        update(update) {
          assert.deepEqual(Object.keys(update), ["image_url"]);
          const filters = {};
          return {
            eq(key, value) { filters[key] = value; return this; },
            is(key, value) { assert.equal(value, null); return this.eq(key, value); },
            select() {
              const { slug, image_url } = filters;
              if (urls.get(slug) !== image_url) return { data: [] };
              calls.writes.push(slug);
              urls.set(slug, update.image_url);
              return { data: [{ slug }] };
            },
          };
        },
      };
    },
  };
  const run = (get, extra = {}) => publishCatalogImages(db, images, {
    hook, recoverDeploy: true, allowed: () => true,
    now: () => calls.ms, pause: ms => { calls.ms += ms; },
    request(url, options) {
      if (options.method === "POST") {
        assert.equal(url, hook);
        assert.equal(options.redirect, "error");
        calls.hooks++;
        return status(201);
      }
      calls.probes.push(url);
      return get(url);
    },
    ...extra,
  });
  return { calls, images, run, urls, db };
}

test("Missed deployment: one delayed hook, two verified writes, then no work", async t => {
  const { calls, run } = await setup(t, 100);
  const result = await run(() => calls.hooks ? webp() : status(404));
  assert.equal(result.unchanged, 98);
  assert.equal(result.published, 2);
  assert.equal(calls.hooks, 1);
  assert.equal(calls.reads, 3);
  assert.ok(calls.ms >= 120_000 && calls.ms < 600_000);
  const probes = calls.probes.length;
  assert.ok(calls.probes.every(url => /\/(ordok|wizardz)\.webp$/.test(url)));
  const again = await run(() => webp());
  assert.equal(again.unchanged, 100);
  assert.equal(calls.probes.length, probes);
  assert.equal(calls.writes.length, 2);
});

test("Only publish the file that is ready, resume the other after restart without a new push", async t => {
  const { calls, run, urls } = await setup(t);
  const first = await run(url => url.includes("ordok") ? webp() : status(404), { hook: "" });
  assert.equal(first.failed.length, 1);
  assert.deepEqual(calls.writes, ["ordok"]);
  assert.equal(urls.get("wizardz"), "/old.webp");
  assert.equal(calls.ms, 600_000);
  assert.equal(calls.hooks, 0);
  const second = await run(() => webp());
  assert.equal(second.published, 1);
  assert.deepEqual(calls.writes, ["ordok", "wizardz"]);
});

test("Check-only probes even unchanged images without writing to Supabase or calling the hook", async t => {
  const { calls, run } = await setup(t, 4);
  const result = await run(() => webp(), { checkOnly: true });
  assert.equal(result.verified, 4);
  assert.equal(result.wouldUpdate, 2);
  assert.equal(calls.writes.length + calls.hooks + calls.ms, 0);
});

test("Reject a 200 HTML page, different bytes, truncation, HTTP errors or offline server", async t => {
  const { calls, run } = await setup(t);
  for (const get of [
    () => new Response(body, { headers: { "content-type": "text/html" } }),
    () => webp(Buffer.alloc(268, 1)), () => webp(body.subarray(0, 100)),
    () => status(404), () => status(503), () => { throw new Error("offline"); },
  ]) {
    const result = await run(get, { recoverDeploy: false });
    assert.equal(result.failed.length, 2);
  }
  assert.equal(calls.writes.length + calls.hooks, 0);
});

test("A transient server error does not trigger a build", async t => {
  const { calls, run } = await setup(t);
  const result = await run(() => calls.ms < 150_000 ? status(503) : webp());
  assert.equal(calls.hooks, 0);
  assert.equal(result.published, 2);
});

test("A persistent 404 triggers at most one hook even if that hook fails", async t => {
  const { calls, run } = await setup(t);
  let posts = 0;
  const result = await run(null, { request: (_, options) => {
    if (options.method === "POST") { posts++; throw new Error("unavailable"); }
    return status(404);
  } });
  assert.equal(posts, 1);
  assert.equal(calls.ms, 600_000);
  assert.equal(result.failed.length, 2);
  assert.equal(calls.writes.length, 0);
});

test("No hook with diverged Git state or an untrusted hook address", async t => {
  for (const options of [{ allowed: () => false }, { hook: "https://example.invalid/hook" }]) {
    const { calls, run } = await setup(t);
    const result = await run(() => status(404), options);
    assert.equal(calls.hooks, 0);
    assert.equal(result.failed.length, 2);
  }
});

test("Do not overwrite a concurrent change or claim success on an absent row", async t => {
  const { urls, run, calls } = await setup(t);
  urls.delete("wizardz");
  const result = await run(() => { urls.set("ordok", "/other.webp"); return webp(); });
  assert.equal(result.failed.length, 2);
  assert.equal(calls.writes.length, 0);
  assert.equal(urls.get("ordok"), "/other.webp");
});

test("Fail closed when Supabase cannot be read", async t => {
  const { db, calls, run } = await setup(t);
  db.from = () => ({ select: () => ({ in: () => ({ error: {} }) }) });
  await assert.rejects(run(() => webp()), /Cannot read/);
  assert.equal(calls.writes.length + calls.probes.length + calls.hooks, 0);
});
