// Types of `ctx.storage` / `ctx.images` in actions (implemented by @freecorps/ember-runtime, which has the R2 and Images
// bindings). Kept here so ActionCtx stays a pure type.
import type { FileId } from "@freecorps/ember-values";

import type { CollectFile, DeleteFileOptions, FileMetadata, GetUrlOptions, UploadOptions, UploadTicket } from "./files.ts";

export interface StoredFile {
  storageId: string;
  size: number;
  sha256: string | null;
  contentType: string | null;
  /** The bytes as a stream (read once). */
  body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  /** As text (UTF-8). The bytes are read once: by this, `body`, `arrayBuffer()` or `blob()`. */
  text(): Promise<string>;
  /** All of it as a `Blob`, held in memory, which may be read again. Its `type` is the one the file was stored with, or "". */
  blob(): Promise<Blob>;
}

/** A stored file, read in parts (`ctx.storage.open`). */
export interface OpenedFile {
  storageId: string;
  size: number;
  sha256: string | null;
  contentType: string | null;
  /**
   * `length` bytes from `offset`, all of them inside the file (`ValidationError` otherwise). Each call is one read of R2,
   * and none asks the shard again. `FileChanged` when the object is no longer the one that was opened: the file was deleted
   * meanwhile. Two parts are never of two files.
   */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export type StorableData = Uint8Array | ArrayBuffer | Blob | string;

export interface ActionStorage {
  getUrl(storageId: string, opts?: GetUrlOptions): Promise<string | null>;
  getMetadata(storageId: string): Promise<FileMetadata | null>;
  /** The object's bytes (null when unknown or not uploaded yet). */
  get(storageId: string): Promise<StoredFile | null>;
  /**
   * The file, to read in parts: for a format whose index is at its end (a zip), or one too large to hold. Null when `get`
   * answers null. It reads no byte itself.
   */
  open(storageId: string): Promise<OpenedFile | null>;
  /** Hashes and stores bytes (content-addressed, deduplicated per shard); returns a ready storage id. `collect`: see `CollectFile`. */
  store(data: StorableData, opts?: { contentType?: string; collect?: CollectFile }): Promise<FileId>;
  /** Same as `ctx.storage.generateUploadUrl` in a mutation, through an RPC to the shard. */
  generateUploadUrl(opts?: UploadOptions): Promise<UploadTicket>;
  /** As in a mutation (`StorageWriter.delete`). */
  delete(storageId: string, opts?: DeleteFileOptions): Promise<void>;
}

/** Subset of the Images binding transform options (https://developers.cloudflare.com/images/transform-images/bindings/). */
export interface ImageTransform {
  width?: number;
  height?: number;
  fit?: "scale-down" | "contain" | "cover" | "crop" | "pad";
  rotate?: 90 | 180 | 270;
  [k: string]: unknown;
}
export interface ImageOutput {
  format: "image/webp" | "image/avif" | "image/jpeg" | "image/png" | "image/gif" | string;
  quality?: number;
}
export type ImageInput = string /* storage id */ | Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>;

export interface ActionImages {
  /** Runs the Images binding: input (a storage id or bytes) → transform → output. */
  transform(input: ImageInput, transform: ImageTransform, output?: ImageOutput): Promise<{ bytes: Uint8Array; contentType: string }>;
  /** Width/height/format (free in the Images binding). */
  info(input: ImageInput): Promise<{ width?: number; height?: number; format: string; fileSize?: number }>;
  /** transform + `storage.store`: a thumbnail as a new storage id. */
  thumbnail(storageId: string, opts?: { width?: number; height?: number; format?: ImageOutput["format"]; quality?: number; fit?: ImageTransform["fit"] }): Promise<string>;
}
