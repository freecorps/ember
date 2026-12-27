// Which objects and functions that a package made as the module loaded may be given something of a call (#598, module-state.ts).
//
//   const first = once((row) => row.name);            first(row)            // answers every later call with the first one's row
//   const index = new Index();                        index.addAll([row])   // keeps the row for whoever asks next
//
// What such a value does with what it is given is in the package, which is not read. So it is a list of what is known to keep
// nothing, each with its reason; what is not here has an item. Nothing is added here because it is common: only because each call
// of it answers from what that call gave.

/** `only`: the methods that it goes for ("" : the value itself, called); all of them, and the value, when there is none. */
interface Known {
  of: RegExp;
  only?: ReadonlySet<string>;
}
const names = (all: string): ReadonlySet<string> => new Set(all.split(" "));
const from = (all: string): RegExp => new RegExp(`^(${all.split(" ").map((x) => x.replace(/[.\\]/g, "\\$&").replace("*", "[^/]+")).join("|")})(/|$)`);

const KNOWN: readonly Known[] = [
  // Ember's own, in an app that was converted: what it makes at module level is a definition (`defineErrors`, a validator, a table),
  // made to be used by all the shards of an isolate.
  { of: from("@freecorps/ember-server") },
  // Schemas, by the methods that check what they are given, and by those that give another schema and leave this one as it is.
  // (Not `add` and the like: a registry of zod keeps what it is given. Not `ajv`: a validator of it has the errors of its last
  // call in `validate.errors`.) "": a type of arktype, and a parser of valibot, are called themselves.
  {
    of: from("zod valibot yup joi superstruct arktype @sinclair/typebox"),
    only: names(
      " allows assert attempt cast Check Clean Convert create Decode decode decodeAsync Encode encode encodeAsync Errors from is isType isValid isValidSync mask Parse parse parseAsync safeDecode safeDecodeAsync safeEncode safeEncodeAsync safeParse safeParseAsync spa validate validateAsync validateSync" +
        " and array catch concat default extend keys length max merge min nullable nullish omit optional or partial passthrough pick pipe refine required strict strip superRefine transform valid",
    ),
  },
  // Parsers and formatters, by the methods that make a text or a tree of the text they are given.
  { of: from("markdown-it"), only: names("render renderInline parse parseInline") },
  { of: from("marked"), only: names("parse parseInline lexer") },
  { of: from("turndown"), only: names("turndown") },
  { of: from("fast-xml-parser"), only: names("parse build validate") },
  { of: from("intl-messageformat"), only: names("format formatToParts resolvedOptions") },
  { of: from("js-tiktoken tiktoken"), only: names("encode encode_ordinary decode") },
  // Functions that are made of a pattern, a template or a set of class names, and give a text or a match of what they are given.
  // (`tailwind-merge` keeps its answers by the whole text that it was asked for, which has all that the answer is made of.)
  { of: from("html-to-text handlebars path-to-regexp picomatch class-variance-authority tailwind-variants tailwind-merge"), only: names("") },
  // An id of so many characters, drawn anew.
  { of: from("nanoid"), only: names("") },
  // The signature of a request, checked with the secret that the object was made with.
  { of: from("stripe"), only: names("constructEvent generateTestHeaderString") },
  { of: from("svix standardwebhooks"), only: names("verify sign") },
  // The models of the AI SDK: given a name and settings, each call makes the description of a model.
  { of: from("@ai-sdk/* @openrouter/ai-sdk-provider workers-ai-provider"), only: names(" chat completion embedding embeddingModel image imageModel languageModel responses speech textEmbedding textEmbeddingModel transcription") },
  // Clients of HTTP, and of a database by a template (sql`…`): each call is a request of its own.
  { of: from("postgres @neondatabase/serverless"), only: names("") },
  { of: from("axios ky ofetch @octokit/* octokit"), only: names(" delete get head options patch post put request") },
];
/** Whether what `module` made keeps nothing of what `method` of it is given (`undefined`: a method whose name is not known; "": it is called itself). */
export const keepsNothing = (module: string, method: string | undefined): boolean => KNOWN.some((x) => x.of.test(module) && (!x.only || (method !== undefined && x.only.has(method))));

/**
 * Functions of packages that are known to keep what a call gives the function that they make, or its answer, by the last name or the
 * module they go by: `once(f)`, `_.memoize(f)`, `pMemoize(f)`, the default of `lodash/debounce`. And a class: a `DataLoader` answers
 * from the rows that it has loaded.
 */
const KEEPERS = /(^|[/.-])(once|onetime|once-fn|memo|mem|moize|debounce|throttle|memoize-one|createSelector|createSelectorCreator|DataLoader|dataloader)$|memoi[sz]/i;
export const isKeeper = ({ module, name }: { module: string; name: string }): boolean => !/^(node:)?events$|^react$/.test(module) && KEEPERS.test(name === "default" || !name ? module : name);

/** What gives a schema a value to answer with: `.catch([])`, `v.fallback(schema, {})`. */
export const ANSWERS = names("_default catch _catch default defaulted exactOptional fallback nullable nullish optional undefinedable");
/** Those of them whose value goes through the schema first, or is copied: an empty list or object of a schema of one is made anew. */
export const ANSWERS_ANEW = names("_default default exactOptional nullable nullish optional undefinedable");

/** Methods that ask an object for what is there: what put it there has an item of its own. */
export const ASKED = names("get has includes is of peek");
/** Methods that, waited for, say that what they are given goes elsewhere. (Not `load`, `fetch`, `run`, `wrap`: a loader has the same names.) */
export const SENT = names("embedContent embedDocuments embedQuery execute generateContent publish query request send sendBatch sendEmail sendMail sendMessage verifyIdToken");
