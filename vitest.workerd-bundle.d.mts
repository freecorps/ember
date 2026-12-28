import type { Plugin } from "vitest/config";

export declare const bundleRule: { type: "ESModule"; include: string[]; fallthrough: true };
export declare function workerdBundle(options?: { inline?: RegExp; also?: string[] }): Plugin;
