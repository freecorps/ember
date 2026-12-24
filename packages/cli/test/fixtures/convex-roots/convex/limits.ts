import { ActionRetrier } from "@convex-dev/action-retrier";

export const limiter = new ActionRetrier({ perMinute: { kind: "fixed window", rate: 10, period: 60_000 } });
