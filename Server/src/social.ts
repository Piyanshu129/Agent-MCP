import { TwitterApi, ApiResponseError } from "twitter-api-v2";
import type { ServerConfig } from "./config.js";

export interface PublishedPost {
  id: string;
  text: string;
  url: string;
}

/** The platform-specific part. Add Bluesky / LinkedIn by implementing this interface. */
export interface SocialClient {
  readonly platform: string;
  readonly dryRun: boolean;
  post(text: string, opts?: { replyToId?: string }): Promise<PublishedPost>;
  thread(texts: string[]): Promise<PublishedPost[]>;
  delete(id: string): Promise<void>;
}

export class SocialApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SocialApiError";
  }
}

const tweetUrl = (id: string) => `https://x.com/i/web/status/${id}`;

function toSocialError(err: unknown): SocialApiError {
  if (err instanceof ApiResponseError) {
    const data = err.data as { detail?: string; title?: string; errors?: { message?: string }[] } | undefined;
    const detail = data?.detail || data?.errors?.[0]?.message || data?.title || err.message;
    const hint =
      err.code === 401
        ? " (check your X API keys)"
        : err.code === 403
          ? " (the app may lack write permission, or this is a duplicate post)"
          : err.code === 429
            ? " (rate limited; try again later)"
            : "";
    return new SocialApiError(`X API error ${err.code}: ${detail}${hint}`, err.code);
  }
  return new SocialApiError(err instanceof Error ? err.message : String(err));
}

export class TwitterClient implements SocialClient {
  readonly platform = "x";
  readonly dryRun = false;
  private client: TwitterApi;

  constructor(keys: Required<ServerConfig["twitter"]>) {
    this.client = new TwitterApi(keys);
  }

  async post(text: string, opts: { replyToId?: string } = {}): Promise<PublishedPost> {
    try {
      const res = await this.client.v2.tweet(
        text,
        opts.replyToId ? { reply: { in_reply_to_tweet_id: opts.replyToId } } : undefined,
      );
      return { id: res.data.id, text: res.data.text, url: tweetUrl(res.data.id) };
    } catch (err) {
      throw toSocialError(err);
    }
  }

  async thread(texts: string[]): Promise<PublishedPost[]> {
    try {
      const res = await this.client.v2.tweetThread(texts);
      return res.map((r) => ({ id: r.data.id, text: r.data.text, url: tweetUrl(r.data.id) }));
    } catch (err) {
      throw toSocialError(err);
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.client.v2.deleteTweet(id);
    } catch (err) {
      throw toSocialError(err);
    }
  }
}

/** Never touches the network. Used for tests, demos, and when no keys are configured. */
export class DryRunClient implements SocialClient {
  readonly platform = "x";
  readonly dryRun = true;
  private counter = 0;
  readonly published: PublishedPost[] = [];
  readonly deleted: string[] = [];

  private make(text: string): PublishedPost {
    const id = `dry-${Date.now()}-${++this.counter}`;
    const post = { id, text, url: tweetUrl(id) };
    this.published.push(post);
    return post;
  }

  async post(text: string): Promise<PublishedPost> {
    return this.make(text);
  }

  async thread(texts: string[]): Promise<PublishedPost[]> {
    return texts.map((t) => this.make(t));
  }

  async delete(id: string): Promise<void> {
    this.deleted.push(id);
  }
}

export function createSocialClient(config: ServerConfig): SocialClient {
  if (config.dryRun) return new DryRunClient();
  const { appKey, appSecret, accessToken, accessSecret } = config.twitter;
  if (!appKey || !appSecret || !accessToken || !accessSecret) {
    throw new Error("DRY_RUN=false but X API keys are missing. Set all four TWITTER_* variables.");
  }
  return new TwitterClient({ appKey, appSecret, accessToken, accessSecret });
}
