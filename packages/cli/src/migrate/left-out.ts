// A file that the codemod fails on (#553): a syntax error in it, or a throw of the codemod's own, or of TypeScript, while
// it is read or rewritten. It is left out, and the conversion starts again from nothing without it (index.ts), so what
// other files were made on the promise that it converts is not kept: no edit, no synchronous copy, no `await` removed for
// one of its functions. What is written in its place throws as it loads, with the original in comments, so that the app
// cannot run until someone ported it.

/** How the first line of what is written in the place of such a file starts: another run knows it by it. */
export const LEFT_OUT = "// NOT CONVERTED by `ember migrate convex`.";

/** How the error of a file with a syntax error starts: it is not the codemod's fault. */
export const NO_PARSE = "it does not parse";

/** Files the codemod failed on, by path, with what was thrown. */
export class FileError extends Error {
  readonly files: ReadonlyMap<string, unknown>;
  constructor(files: ReadonlyMap<string, unknown>) {
    const list = [...files].map(([file, e]) => `${file}: ${errorText(e)}`);
    super(`ember migrate convex failed on ${list.join("\n")}`, { cause: [...files.values()][0] });
    this.name = "FileError";
    this.files = files;
  }
}

/** Does `run`: what it throws names the file it was about then, `at()` (a path in the folder; undefined: no one file). */
export function inFile<T>(at: () => string | undefined, run: () => T): T {
  try {
    return run();
  } catch (e) {
    const file = e instanceof FileError ? undefined : at();
    throw file === undefined ? e : new FileError(new Map([[file, e]]));
  }
}

/** What was thrown, in one line: the message may have a whole program in it. */
export function errorText(e: unknown): string {
  const text = (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).replace(/[`\s\u2028\u2029]+/g, " ").trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/** Whether `text` is what an earlier run wrote in the place of a file, and no one ported since. */
export const isLeftOut = (text: string): boolean => text.split("\n").some((x) => x.startsWith(LEFT_OUT)) && /^throw new Error\(/m.test(text);

/** The module written in the place of `file`: loading it throws, and it exports nothing. */
export function leftOutFile(file: string, original: string, error: string): string {
  const why = `${file} was not converted by \`ember migrate convex\` (${error}): port it by hand, from the original in its comments`;
  // (Every end of a line that TypeScript knows ends a comment too.)
  const lines = original.replace(/^\uFEFF/, "").split(/\r\n|[\n\r\u2028\u2029]/);
  return `${LEFT_OUT} The conversion of this file failed: ${error}
// Nothing that loads it runs until it is ported: write it for Ember (docs/migrate-from-convex.md) and delete the \`throw\`.
export {};
throw new Error(${JSON.stringify(why)});

// The original:
${lines.map((x) => (x ? `// ${x}` : "//")).join("\n")}
`;
}
