// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// Per-user fixed-window limit on tool calls. In-memory, so it applies per replica.

export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly perMinute: number, private readonly now: () => number = Date.now) {}

  /** Records one call for the key; returns false when the key is over its limit. */
  allow(key: string): boolean {
    if (this.perMinute <= 0) return true;
    const now = this.now();
    const window = this.windows.get(key);
    if (!window || now - window.start >= 60_000) {
      this.windows.set(key, { start: now, count: 1 });
      this.prune(now);
      return true;
    }
    window.count += 1;
    return window.count <= this.perMinute;
  }

  private prune(now: number): void {
    if (this.windows.size < 10_000) return;
    for (const [key, window] of this.windows) {
      if (now - window.start >= 60_000) this.windows.delete(key);
    }
  }
}

/**
 * Per-user cap on tool calls per UTC day. In memory, so it applies per replica; with N replicas a
 * user can make up to N times the limit until a shared counter replaces it.
 */
export class DailyLimiter {
  private day = "";
  private readonly counts = new Map<string, number>();

  constructor(private readonly perDay: number, private readonly now: () => number = Date.now) {}

  /** Records one call for the key; returns false when the key is over its daily limit. */
  allow(key: string): boolean {
    if (this.perDay <= 0) return true;
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.counts.clear();
    }
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return count <= this.perDay;
  }
}
