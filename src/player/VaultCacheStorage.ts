import type { DataAdapter } from "obsidian";
import type { CacheStorage } from "./AudioDiskCache";

/**
 * Vault-scoped CacheStorage backed by Obsidian's DataAdapter: all cache IO
 * stays inside the vault through the sanctioned plugin-data folder, with no
 * direct Node filesystem access.
 */
export class VaultCacheStorage implements CacheStorage {
  private adapter: DataAdapter;

  constructor(adapter: DataAdapter) {
    this.adapter = adapter;
  }

  mkdir(path: string): Promise<void> {
    return this.adapter.mkdir(path);
  }

  async list(path: string): Promise<string[]> {
    const listed = await this.adapter.list(path);
    return [...listed.files, ...listed.folders];
  }

  async stat(path: string): Promise<{ size: number; type: "file" | "folder" } | null> {
    const stat = await this.adapter.stat(path);
    if (!stat) return null;
    return { size: stat.size, type: stat.type };
  }

  read(path: string): Promise<string> {
    return this.adapter.read(path);
  }

  readBinary(path: string): Promise<ArrayBuffer> {
    return this.adapter.readBinary(path);
  }

  write(path: string, data: string): Promise<void> {
    return this.adapter.write(path, data);
  }

  writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    return this.adapter.writeBinary(path, data);
  }

  rmdir(path: string, recursive: boolean): Promise<void> {
    return this.adapter.rmdir(path, recursive);
  }

  exists(path: string): Promise<boolean> {
    return this.adapter.exists(path);
  }
}
