import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export interface HistoryEntry {
  id: string;
  text: string;
  url: string;
  platform: string;
  createdAt: string;
  dryRun: boolean;
  threadId?: string;
  deletedAt?: string;
}

export type ScheduledStatus = "pending" | "published" | "failed" | "cancelled";

export interface ScheduledPost {
  id: string;
  text: string;
  publishAt: string;
  status: ScheduledStatus;
  createdAt: string;
  postId?: string;
  error?: string;
}

interface StoreData {
  history: HistoryEntry[];
  scheduled: ScheduledPost[];
}

const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Small JSON-file store for post history ("memory" of what was posted) and the schedule queue.
 * Writes are serialized and atomic (write temp file, then rename).
 */
export class Store {
  private data: StoreData = { history: [], scheduled: [] };
  private writing: Promise<void> = Promise.resolve();

  private constructor(private readonly file: string) {}

  /** Pass an empty path to keep everything in memory (tests). */
  static async open(file: string): Promise<Store> {
    const store = new Store(file);
    if (file) {
      try {
        const raw = await readFile(file, "utf8");
        const parsed = JSON.parse(raw) as Partial<StoreData>;
        store.data = { history: parsed.history ?? [], scheduled: parsed.scheduled ?? [] };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    return store;
  }

  private persist(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot, "utf8");
      await rename(tmp, this.file);
    });
    return this.writing;
  }

  // ---- history ----

  history(limit = 20, includeDeleted = false): HistoryEntry[] {
    return this.data.history
      .filter((h) => includeDeleted || !h.deletedAt)
      .slice(-limit)
      .reverse();
  }

  getHistoryEntry(id: string): HistoryEntry | undefined {
    return this.data.history.find((h) => h.id === id);
  }

  /** Finds a live post with the same text (ignoring case and whitespace). */
  findDuplicate(text: string): HistoryEntry | undefined {
    const n = normalize(text);
    return this.data.history.find((h) => !h.deletedAt && normalize(h.text) === n);
  }

  async addHistory(entries: Omit<HistoryEntry, "createdAt">[]): Promise<void> {
    const createdAt = new Date().toISOString();
    this.data.history.push(...entries.map((e) => ({ ...e, createdAt })));
    await this.persist();
  }

  async markDeleted(id: string): Promise<boolean> {
    const entry = this.getHistoryEntry(id);
    if (!entry) return false;
    entry.deletedAt = new Date().toISOString();
    await this.persist();
    return true;
  }

  // ---- schedule ----

  scheduled(status?: ScheduledStatus): ScheduledPost[] {
    return this.data.scheduled
      .filter((s) => !status || s.status === status)
      .sort((a, b) => a.publishAt.localeCompare(b.publishAt));
  }

  getScheduled(id: string): ScheduledPost | undefined {
    return this.data.scheduled.find((s) => s.id === id);
  }

  async schedule(text: string, publishAt: Date): Promise<ScheduledPost> {
    const item: ScheduledPost = {
      id: randomUUID(),
      text,
      publishAt: publishAt.toISOString(),
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    this.data.scheduled.push(item);
    await this.persist();
    return item;
  }

  due(now = new Date()): ScheduledPost[] {
    return this.scheduled("pending").filter((s) => new Date(s.publishAt) <= now);
  }

  async updateScheduled(id: string, patch: Partial<ScheduledPost>): Promise<ScheduledPost | undefined> {
    const item = this.getScheduled(id);
    if (!item) return undefined;
    Object.assign(item, patch);
    await this.persist();
    return item;
  }
}
