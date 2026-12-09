import { log } from "./config.js";
import type { SocialClient } from "./social.js";
import type { Store } from "./store.js";

/** Publishes due scheduled posts. Returns how many were attempted. */
export async function runDuePosts(store: Store, social: SocialClient, now = new Date()): Promise<number> {
  const due = store.due(now);
  for (const item of due) {
    try {
      const post = await social.post(item.text);
      await store.addHistory([{ ...post, platform: social.platform, dryRun: social.dryRun }]);
      await store.updateScheduled(item.id, { status: "published", postId: post.id });
      log(`Published scheduled post ${item.id} -> ${post.url}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await store.updateScheduled(item.id, { status: "failed", error });
      log(`Scheduled post ${item.id} failed: ${error}`);
    }
  }
  return due.length;
}

export function startScheduler(store: Store, social: SocialClient, intervalMs: number): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runDuePosts(store, social);
    } catch (err) {
      log("Scheduler error:", err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
