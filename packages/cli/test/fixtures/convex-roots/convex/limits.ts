import { RateLimiter } from "@convex-dev/rate-limiter";

export const limiter = new RateLimiter({ perMinute: { kind: "fixed window", rate: 10, period: 60_000 } });
