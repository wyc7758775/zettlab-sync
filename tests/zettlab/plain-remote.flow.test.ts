import assert from "node:assert/strict";
import { describe, it } from "mocha";
import type { Entity } from "../../src/baseTypes";
import { FakeFs } from "../../src/fsAll";
import { PlainRemoteFs } from "../../src/fsPlain";
import type { InternalDBs } from "../../src/localdb";
import { normalizeSettings } from "../../src/settingsModel";
import { DirectoryListingUnavailable, walkWebdavTree } from "../../src/webdavTreeWalker";
import type { FileStat } from "webdav";
import { syncer } from "../../src/sync";
import {
  EmptySideProtectionError,
  ProtectModifyError,
  type ProtectModifyDetails,
} from "../../src/syncSafety";

class MemoryFs extends FakeFs {
  kind = "memory";
  private files = new Map<string, ArrayBuffer>();
  private mtimes = new Map<string, number>();
  private folders = new Set<string>();

  private addParentFolders(key: string): void {
    const parts = key.replace(/\/$/, "").split("/");
    for (let index = 1; index < parts.length; index += 1) {
      this.folders.add(`${parts.slice(0, index).join("/")}/`);
    }
  }

  async walk(): Promise<Entity[]> {
    return [
      ...[...this.folders].map((key) => ({
        key,
        keyRaw: key,
        size: 0,
        sizeRaw: 0,
      })),
      ...[...this.files.entries()].map(([key, content]) => ({
        key,
        keyRaw: key,
        size: content.byteLength,
        sizeRaw: content.byteLength,
        mtimeCli: this.mtimes.get(key) ?? 1,
        mtimeSvr: this.mtimes.get(key) ?? 1,
      })),
    ];
  }
  async walkPartial(): Promise<Entity[]> { return this.walk(); }
  async stat(key: string): Promise<Entity> {
    const content = this.files.get(key);
    if (content === undefined) {
      const folder = key.endsWith("/") ? key : `${key}/`;
      if (!this.folders.has(folder)) throw new Error("missing file");
      return { key: folder, keyRaw: folder, size: 0, sizeRaw: 0 };
    }
    const mtime = this.mtimes.get(key) ?? 1;
    return {
      key,
      keyRaw: key,
      size: content.byteLength,
      sizeRaw: content.byteLength,
      mtimeCli: mtime,
      mtimeSvr: mtime,
    };
  }
  async mkdir(key: string): Promise<Entity> {
    const folder = key.endsWith("/") ? key : `${key}/`;
    this.addParentFolders(folder);
    this.folders.add(folder);
    return { key: folder, keyRaw: folder, size: 0, sizeRaw: 0 };
  }
  async writeFile(key: string, content: ArrayBuffer, mtime = 1): Promise<Entity> {
    this.addParentFolders(key);
    this.files.set(key, content);
    this.mtimes.set(key, mtime);
    return this.stat(key);
  }
  async readFile(key: string): Promise<ArrayBuffer> {
    return this.files.get(key)?.slice(0) ?? new ArrayBuffer(0);
  }
  async rename(key1: string, key2: string): Promise<void> {
    this.files.set(key2, await this.readFile(key1));
    this.mtimes.set(key2, this.mtimes.get(key1) ?? 1);
    this.files.delete(key1);
    this.mtimes.delete(key1);
  }
  async rm(key: string): Promise<void> {
    if (key.endsWith("/")) {
      for (const file of [...this.files.keys()]) {
        if (file.startsWith(key)) {
          this.files.delete(file);
          this.mtimes.delete(file);
        }
      }
      for (const folder of [...this.folders]) {
        if (folder.startsWith(key)) this.folders.delete(folder);
      }
    }
    this.files.delete(key);
    this.folders.delete(key.endsWith("/") ? key : `${key}/`);
    this.mtimes.delete(key);
  }
  clearFiles(): void {
    this.files.clear();
    this.mtimes.clear();
  }
  has(key: string): boolean {
    return this.files.has(key);
  }
  async checkConnect(): Promise<boolean> { return true; }
  async getUserDisplayName(): Promise<string> { return "memory"; }
  async revokeAuth(): Promise<void> {}
  allowEmptyFile(): boolean { return true; }
}

class MemoryTable {
  private readonly records = new Map<string, unknown>();
  constructor(private readonly beforeRemove?: () => Promise<void>) {}
  async setItem(key: string, value: unknown): Promise<unknown> { this.records.set(key, value); return value; }
  async removeItem(key: string): Promise<void> {
    await this.beforeRemove?.();
    this.records.delete(key);
  }
  async getItems(): Promise<Record<string, Entity | null>> { return Object.fromEntries(this.records) as Record<string, Entity | null>; }
  has(key: string): boolean { return this.records.has(key); }
  size(): number { return this.records.size; }
}

describe("plain remote sync boundary", () => {
  it("keeps paths and content plaintext through the transform layer", async () => {
    const remote = new PlainRemoteFs(new MemoryFs());
    const content = new TextEncoder().encode("# Readable Markdown").buffer;
    await remote.writeFile("note.md", content, 1, 1);

    const entries = await remote.walk();
    assert.equal(entries[0].key, "note.md");
    assert.equal(entries[0].keyEnc, "note.md");
    assert.equal(entries[0].sizeEnc, content.byteLength);
    assert.equal(new TextDecoder().decode(await remote.readFile("note.md")), "# Readable Markdown");
    assert.deepEqual(await remote.isPasswordOk(), { ok: true, reason: "plain_remote" });
  });

  it("stops before planning or mutating either side after three directory 503s", async () => {
    const local = new MemoryFs();
    const remote = new MemoryFs();
    const calls: string[] = [];
    const mutations: string[] = [];
    for (const fs of [local, remote]) {
      for (const method of ["writeFile", "rm", "mkdir", "rename"] as const) {
        fs[method] = async () => { mutations.push(method); throw Error("unexpected mutation"); };
      }
    }
    remote.walk = async () => {
      await walkWebdavTree("vault", async path => {
        calls.push(path);
        if (path === "/vault") return ["child", "ok", "later"].map(name => ({
          filename: "/vault/" + name, type: "directory"
        } as FileStat));
        if (path === "/vault/ok") return [{ filename: "/vault/ok/note.md", type: "file" } as FileStat];
        throw Object.assign(Error("Unavailable"), { status: 503 });
      }, true);
      throw Error("incomplete listing returned");
    };
    const plans = new MemoryTable();
    const db = { syncPlansTbl: plans, prevSyncRecordsTbl: new MemoryTable() } as unknown as InternalDBs;
    let failure: Error | undefined;
    const lock: boolean[] = [];
    await syncer(local, remote, new PlainRemoteFs(remote), undefined, db,
      "manual", "default", "vault", ".obsidian", normalizeSettings(undefined),
      () => "", held => lock.push(held), undefined, async (_, err) => { failure = err; });
    assert.ok(failure instanceof DirectoryListingUnavailable);
    assert.deepEqual(calls, ["/vault", "/vault/child", "/vault/ok", "/vault/child", "/vault/child"]);
    assert.equal(plans.size(), 0);
    assert.deepEqual(mutations, []);
    assert.deepEqual(lock, [true, false]);
  });

  it("uploads a newly created local note through the sync engine", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });
    const local = new MemoryFs();
    const remote = new MemoryFs();
    const plainRemote = new PlainRemoteFs(remote);
    const content = new TextEncoder().encode("# First sync").buffer;
    await local.writeFile("first.md", content, 1, 1);
    const syncPlans = new MemoryTable();
    const previousRecords = new MemoryTable();
    const database = {
      syncPlansTbl: syncPlans,
      prevSyncRecordsTbl: previousRecords,
    } as unknown as InternalDBs;
    let syncError = "";

    await syncer(
      local,
      remote,
      plainRemote,
      undefined,
      database,
      "manual",
      "default",
      "test-vault",
      ".obsidian",
      normalizeSettings(undefined),
      () => "safety limit reached",
      () => undefined,
      undefined,
      async (_trigger, error) => {
        syncError = error.message;
      }
    );

    assert.equal(syncError, "");
    assert.equal(new TextDecoder().decode(await remote.readFile("first.md")), "# First sync");
    assert.equal(syncPlans.size(), 1);
    assert.equal(previousRecords.size(), 1);
  });

  it("waits for obsolete history cleanup before completing the sync", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });
    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    });
    let removalStarted!: () => void;
    const removalStart = new Promise<void>((resolve) => {
      removalStarted = resolve;
    });
    const previousRecords = new MemoryTable(async () => {
      removalStarted();
      await removalGate;
    });
    await previousRecords.setItem("test-vault\tdefault\tremoved.md", {
      key: "removed.md",
      keyRaw: "removed.md",
      size: 1,
      sizeRaw: 1,
    });
    const database = {
      syncPlansTbl: new MemoryTable(),
      prevSyncRecordsTbl: previousRecords,
    } as unknown as InternalDBs;
    const local = new MemoryFs();
    const remote = new MemoryFs();
    const stableContent = new TextEncoder().encode("stable").buffer;
    await local.writeFile("stable.md", stableContent, 1, 1);
    await remote.writeFile("stable.md", stableContent, 1, 1);
    let completed = false;

    const running = syncer(
      local,
      remote,
      new PlainRemoteFs(remote),
      undefined,
      database,
      "manual",
      "default",
      "test-vault",
      ".obsidian",
      normalizeSettings(undefined),
      () => "safety limit reached",
      () => undefined,
      undefined,
      async (_trigger, error) => {
        throw error;
      }
    ).then(() => {
      completed = true;
    });

    await removalStart;
    assert.equal(completed, false);
    releaseRemoval();
    await running;
    assert.equal(
      previousRecords.has("test-vault\tdefault\tremoved.md"),
      false
    );
  });

  it("continues a protected small-vault sync only after one-time confirmation", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });
    const local = new MemoryFs();
    const remote = new MemoryFs();
    const plainRemote = new PlainRemoteFs(remote);
    const firstVersion = new TextEncoder().encode("first").buffer;
    const secondVersion = new TextEncoder().encode("second").buffer;
    const thirdVersion = new TextEncoder().encode("third").buffer;
    await local.writeFile("one.md", firstVersion, 1, 1);
    await local.writeFile("two.md", firstVersion, 1, 1);
    const database = {
      syncPlansTbl: new MemoryTable(),
      prevSyncRecordsTbl: new MemoryTable(),
    } as unknown as InternalDBs;
    let syncError: Error | undefined;
    const runSync = async (
      confirmProtectedChanges?: (details: ProtectModifyDetails) => Promise<boolean>
    ) => {
      syncError = undefined;
      await syncer(
        local,
        remote,
        plainRemote,
        undefined,
        database,
        "manual",
        "default",
        "test-vault",
        ".obsidian",
        normalizeSettings({ protectModifyPercentage: 50 }),
        () => "safety limit reached",
        () => undefined,
        undefined,
        async (_trigger, error) => {
          syncError = error;
        },
        undefined,
        undefined,
        undefined,
        confirmProtectedChanges
      );
    };

    await runSync();
    assert.equal(syncError, undefined);
    await local.writeFile("one.md", secondVersion, 2, 1);

    await runSync();
    assert.ok(syncError instanceof ProtectModifyError);
    assert.deepEqual(syncError.details.items, [
      { path: "one.md", action: "upload" },
    ]);
    assert.equal(new TextDecoder().decode(await remote.readFile("one.md")), "first");

    let confirmationCount = 0;
    await runSync(async (details) => {
      confirmationCount += 1;
      assert.equal(details.changed, 1);
      assert.equal(details.total, 2);
      return true;
    });
    assert.equal(syncError, undefined);
    assert.equal(confirmationCount, 1);
    assert.equal(new TextDecoder().decode(await remote.readFile("one.md")), "second");

    await local.writeFile("one.md", thirdVersion, 3, 1);
    await runSync();
    assert.ok(syncError instanceof ProtectModifyError);
    assert.equal(new TextDecoder().decode(await remote.readFile("one.md")), "second");
  });

  it("blocks an automatic sync when the remote side suddenly becomes empty", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });
    const local = new MemoryFs();
    const remote = new MemoryFs();
    const database = {
      syncPlansTbl: new MemoryTable(),
      prevSyncRecordsTbl: new MemoryTable(),
    } as unknown as InternalDBs;
    const content = new TextEncoder().encode("keep").buffer;
    await local.writeFile("one.md", content, 1, 1);
    await local.writeFile("two.md", content, 1, 1);

    const run = async (source: "manual" | "auto") => {
      let syncError: Error | undefined;
      await syncer(
        local,
        remote,
        new PlainRemoteFs(remote),
        undefined,
        database,
        source,
        "default",
        "test-vault-empty-side",
        ".obsidian",
        normalizeSettings({ protectModifyPercentage: 100 }),
        () => "safety limit reached",
        () => undefined,
        undefined,
        async (_trigger, error) => {
          syncError = error;
        }
      );
      return syncError;
    };

    assert.equal(await run("manual"), undefined);
    remote.clearFiles();
    const manualError = await run("manual");
    assert.ok(manualError instanceof EmptySideProtectionError);
    assert.equal(local.has("one.md"), true);
    assert.equal(local.has("two.md"), true);
    const error = await run("auto");
    assert.ok(error instanceof EmptySideProtectionError);
    assert.equal(local.has("one.md"), true);
    assert.equal(local.has("two.md"), true);
  });

  it("does not let a 100 percent threshold bypass a full modification plan", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });
    const local = new MemoryFs();
    const remote = new MemoryFs();
    const database = {
      syncPlansTbl: new MemoryTable(),
      prevSyncRecordsTbl: new MemoryTable(),
    } as unknown as InternalDBs;
    const first = new TextEncoder().encode("first").buffer;
    const second = new TextEncoder().encode("second").buffer;
    await local.writeFile("one.md", first, 1, 1);
    await local.writeFile("two.md", first, 1, 1);

    const run = async (): Promise<Error | undefined> => {
      let syncError: Error | undefined;
      await syncer(
        local,
        remote,
        new PlainRemoteFs(remote),
        undefined,
        database,
        "manual",
        "default",
        "test-vault-100-threshold",
        ".obsidian",
        normalizeSettings({ protectModifyPercentage: 100 }),
        () => "safety limit reached",
        () => undefined,
        undefined,
        async (_trigger, error) => {
          syncError = error;
        }
      );
      return syncError;
    };

    assert.equal(await run(), undefined);
    await local.writeFile("one.md", second, 2, 1);
    await local.writeFile("two.md", second, 2, 1);
    const error = await run();
    assert.ok(error instanceof ProtectModifyError);
    assert.equal(new TextDecoder().decode(await remote.readFile("one.md")), "first");
    assert.equal(new TextDecoder().decode(await remote.readFile("two.md")), "first");
  });

  it("ignores exact node_modules segments by default and allows them when disabled", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });

    const run = async (ignoreNodeModules: boolean): Promise<MemoryFs> => {
      const local = new MemoryFs();
      const remote = new MemoryFs();
      await local.writeFile(
        "skills/demo/node_modules/pkg/index.js",
        new TextEncoder().encode("dependency").buffer,
        1,
        1
      );
      await local.writeFile(
        "skills/demo/node_modules_backup/keep.js",
        new TextEncoder().encode("keep").buffer,
        1,
        1
      );
      await local.writeFile(
        "skills/demo/SKILL.md",
        new TextEncoder().encode("skill").buffer,
        1,
        1
      );
      let syncError: Error | undefined;
      await syncer(
        local,
        remote,
        new PlainRemoteFs(remote),
        undefined,
        {
          syncPlansTbl: new MemoryTable(),
          prevSyncRecordsTbl: new MemoryTable(),
        } as unknown as InternalDBs,
        "manual",
        "default",
        `test-vault-${ignoreNodeModules}`,
        ".obsidian",
        normalizeSettings({ ignoreNodeModules }),
        () => "safety limit reached",
        () => undefined,
        undefined,
        async (_trigger, error) => {
          syncError = error;
        }
      );
      assert.equal(syncError, undefined);
      return remote;
    };

    const ignored = await run(true);
    assert.equal(ignored.has("skills/demo/node_modules/pkg/index.js"), false);
    assert.equal(ignored.has("skills/demo/node_modules_backup/keep.js"), true);
    assert.equal(ignored.has("skills/demo/SKILL.md"), true);

    const included = await run(false);
    assert.equal(included.has("skills/demo/node_modules/pkg/index.js"), true);
  });

  it("does not delete an existing remote node_modules tree when the toggle is enabled", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });
    const local = new MemoryFs();
    const remote = new MemoryFs();
    const previousRecords = new MemoryTable();
    const database = {
      syncPlansTbl: new MemoryTable(),
      prevSyncRecordsTbl: previousRecords,
    } as unknown as InternalDBs;
    const dependencyPath = "skills/demo/node_modules/pkg/index.js";
    await local.writeFile(
      dependencyPath,
      new TextEncoder().encode("dependency").buffer,
      1,
      1
    );
    const run = async (ignoreNodeModules: boolean): Promise<void> => {
      let syncError: Error | undefined;
      await syncer(
        local,
        remote,
        new PlainRemoteFs(remote),
        undefined,
        database,
        "manual",
        "default",
        "toggle-vault",
        ".obsidian",
        normalizeSettings({ ignoreNodeModules }),
        () => "safety limit reached",
        () => undefined,
        undefined,
        async (_trigger, error) => {
          syncError = error;
        }
      );
      assert.equal(syncError, undefined);
    };

    await run(false);
    assert.equal(remote.has(dependencyPath), true);
    assert.equal(
      previousRecords.has(`toggle-vault\tdefault\t${dependencyPath}`),
      true
    );
    await local.rm(dependencyPath);
    await run(true);
    assert.equal(remote.has(dependencyPath), true);
    assert.equal(
      previousRecords.has(`toggle-vault\tdefault\t${dependencyPath}`),
      false
    );
  });
});
