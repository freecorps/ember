import type { MutationCtx } from "./_generated/server";

export const withLog = async (ctx: MutationCtx) => {
  const written: string[] = [];
  return {
    ctx: { ...ctx, written },
    args: {},
    onSuccess: () => {
      if (written.length) console.log(written.join());
    },
  };
};
