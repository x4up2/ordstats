import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const SITE = "https://www.ordstats.net";
const WAIT_MS = 600_000; // One shared budget, not ten minutes per file.
const RECOVER_MS = 120_000;
const HOOK_PATTERN = /^https:\/\/api\.vercel\.com\/v1\/integrations\/deploy\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/;

async function currentUrls(db, images) {
  const values = new Map();
  for (let i = 0; i < images.length; i += 40) {
    const slugs = images.slice(i, i + 40).map(({ slug }) => slug);
    const { data, error } = await db.from("collections")
      .select("slug,image_url").in("slug", slugs);
    if (error || !Array.isArray(data)) {
      throw new Error("Cannot read collection URLs from Supabase. Nothing published.");
    }
    for (const row of data) values.set(row.slug, row.image_url);
  }
  return values;
}

async function updateUrl(db, image) {
  // Do not overwrite another process's change during the deployment wait.
  const query = db.from("collections")
    .update({ image_url: image.publicUrl }).eq("slug", image.slug);
  const guarded = image.previous === null
    ? query.is("image_url", null)
    : query.eq("image_url", image.previous);
  const { data, error } = await guarded.select("slug");
  if (error || data?.length !== 1 || data[0].slug !== image.slug) {
    throw new Error(error ? "Supabase update failed" : "Supabase row missing or changed");
  }
}

async function probe(image, request, timeout) {
  // Check the actual URL visitors will use, including the response body.
  const bytes = await readFile(image.filePath);
  if (bytes.length < 32) throw new Error("Local image is empty or too short");
  try {
    const response = await request(SITE + image.publicUrl, {
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(timeout),
    });
    if (response.status !== 200 || !/^image\//i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      return response.status === 200 ? "non-image response" : `HTTP ${response.status}`;
    }
    let offset = 0;
    for await (const chunk of response.body) {
      const expected = bytes.subarray(offset, offset + chunk.length);
      if (!expected.equals(chunk)) return "different bytes";
      offset += chunk.length;
    }
    return offset === bytes.length ? null : "truncated response";
  } catch (error) {
    return error.name === "TimeoutError" ? "timeout" : "network error";
  }
}

function git(...args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  delete env.ORDSTATS_VERCEL_DEPLOY_HOOK;
  delete env.SUPABASE_SECRET_KEY;
  return execFileSync("git", args, {
    timeout: 15_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env,
  }).trim();
}

function canRedeploy(images) {
  // The hook builds remote main. Never use it to try to publish local edits.
  try {
    if (git("branch", "--show-current") !== "main") return false;
    const head = git("rev-parse", "HEAD");
    const remote = git("ls-remote", "--exit-code", "origin", "refs/heads/main");
    if (remote.split(/\s/)[0] !== head) return false;
    const paths = images.map(({ publicUrl }) => "public" + publicUrl);
    git("ls-files", "--error-unmatch", "--", ...paths);
    git("diff", "--quiet", head, "--", ...paths);
    return true;
  } catch {
    return false;
  }
}

async function requestDeploy(images, hook, request, allowed) {
  if (!hook) {
    console.warn("No ORDSTATS_VERCEL_DEPLOY_HOOK configured. Will recheck without redeploying.");
    return;
  }
  if (!HOOK_PATTERN.test(hook)) {
    console.warn("Invalid Vercel deploy hook. Check .env.local.");
    return;
  }
  if (!allowed(images)) {
    console.warn("Skipping deploy hook: could not confirm files on origin/main.");
    return;
  }
  // This URL is a secret. Do not log request errors or response bodies.
  try {
    const response = await request(hook, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    const log = response.ok ? console.log : console.warn;
    log(`Vercel deploy hook: HTTP ${response.status}. Verifying production again.`);
  } catch {
    console.warn("Vercel deploy hook did not respond. Continuing verification.");
  }
}

export async function publishCatalogImages(db, images, {
  checkOnly = false, force = false, recoverDeploy = false,
  hook = process.env.ORDSTATS_VERCEL_DEPLOY_HOOK,
  request = fetch, now = () => performance.now(), pause = sleep, allowed = canRedeploy,
} = {}) {
  const result = { unchanged: 0, verified: 0, published: 0, wouldUpdate: 0, failed: [] };
  const existing = await currentUrls(db, images);
  const pending = new Set();
  const fail = (image, error) => {
    pending.delete(image);
    result.failed.push({ rank: image.rank, slug: image.slug, error });
    console.warn(`#${image.rank} ${image.slug}: ${error}. URL not published.`);
  };

  // Supabase itself is the record of pending work, including after a crash.
  for (const image of images) {
    const previous = existing.get(image.slug);
    if (previous === undefined) {
      fail(image, "Collection missing in Supabase");
      continue;
    }
    if (image.publicUrl === previous) {
      result.unchanged++;
      if (!checkOnly && !force) continue;
    }
    pending.add({ ...image, previous, misses: 0 });
  }

  const recover = recoverDeploy && !checkOnly;
  const start = now();
  const remaining = () => Math.ceil(WAIT_MS - (now() - start));
  let attempted = false;
  let round = 0;

  while (pending.size && remaining() > 0) {
    const batch = [...pending];
    round++;
    for (let i = 0; i < batch.length && remaining() > 0; i += 4) {
      await Promise.all(batch.slice(i, i + 4).map(async (image) => {
        try {
          const reason = await probe(image, request, Math.max(1, Math.min(15_000, remaining())));
          if (reason) {
            image.reason = reason;
            image.misses = reason === "HTTP 404" ? image.misses + 1 : 0;
            return;
          }
          result.verified++;
          if (image.previous !== image.publicUrl) {
            if (checkOnly) {
              result.wouldUpdate++;
            } else {
              await updateUrl(db, image);
              result.published++;
              console.log(`#${image.rank} ${image.slug} → ${image.publicUrl}`);
            }
          }
          pending.delete(image);
        } catch (error) {
          fail(image, error.message);
        }
      }));
    }
    if (!pending.size || !recover || remaining() <= 0) break;

    const missing = [...pending].filter((image) => image.misses >= 3);
    if (!attempted && now() - start >= RECOVER_MS && missing.length) {
      attempted = true;
      await requestDeploy(missing, hook, request, allowed);
    }
    const details = [...pending].map((image) => `${image.slug}: ${image.reason}`);
    console.warn(`Production check ${round}: ${details.join(", ")}`);
    await pause(Math.max(0, Math.min(remaining(), round <= 6 ? 10_000 : 30_000)));
  }

  for (const image of pending) fail(image, image.reason ?? "Verification deadline reached");
  return result;
}
