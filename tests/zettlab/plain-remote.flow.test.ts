import assert from "node:assert/strict";
import { describe, it } from "mocha";
import type { Entity } from "../../src/baseTypes";
import { FakeFs } from "../../src/fsAll";
import { PlainRemoteFs } from "../../src/fsPlain";
import type { InternalDBs } from "../../src/localdb";
import { normalizeSettings } from "../../src/settingsModel";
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

  // strictParents mimics WebDAV: PUT/MKCOL under a missing collection is 409.
  constructor(private readonly strictParents = false) {
    super();
  }

  private assertParentExists(key: string): void {
    if (!this.strictParents) return;
    const parts = key.replace(/\/$/, "").split("/");
    if (parts.length < 2) return;
    const parent = `${parts.slice(0, -1).join("/")}/`;
    if (!this.folders.has(parent)) {
      throw new Error(`${key}: Invalid response: 409 Conflict`);
    }
  }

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
    this.assertParentExists(folder);
    this.addParentFolders(folder);
    this.folders.add(folder);
    return { key: folder, keyRaw: folder, size: 0, sizeRaw: 0 };
  }
  async writeFile(key: string, content: ArrayBuffer, mtime = 1): Promise<Entity> {
    this.assertParentExists(key);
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
  clearAll(): void {
    this.clearFiles();
    this.folders.clear();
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

  for (const syncDirection of ["incremental_push_only", "bidirectional"] as const) {
    it(`adopts same-size copies on a first ${syncDirection} sync without overwriting or prompting`, async () => {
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
      const encode = (text: string) => new TextEncoder().encode(text).buffer;
      for (const name of ["a.md", "b.md", "c.md"]) {
        await local.writeFile(name, encode(`same ${name}`), 10);
        await remote.writeFile(name, encode(`same ${name}`), 99);
      }
      await local.writeFile("differs.md", encode("local longer text"), 10);
      await remote.writeFile("differs.md", encode("remote"), 99);
      await local.writeFile("new.md", encode("only local"), 10);
      const previousRecords = new MemoryTable();
      const database = {
        syncPlansTbl: new MemoryTable(),
        prevSyncRecordsTbl: previousRecords,
      } as unknown as InternalDBs;
      let confirmed: ProtectModifyDetails | undefined;
      let syncError: Error | undefined;

      await syncer(
        local,
        remote,
        new PlainRemoteFs(remote),
        undefined,
        database,
        "auto",
        "default",
        `test-vault-adopt-${syncDirection}`,
        ".obsidian",
        normalizeSettings({ syncDirection, protectModifyPercentage: 50 }),
        () => "safety limit reached",
        () => undefined,
        undefined,
        async (_trigger, error) => {
          syncError = error;
        },
        undefined,
        undefined,
        undefined,
        async (details: ProtectModifyDetails) => {
          confirmed = details;
          return false;
        }
      );

      // Only the size-differing file is a real conflict: 1 of 5 is under 50%.
      assert.equal(syncError, undefined);
      assert.equal(confirmed, undefined);
      assert.equal(new TextDecoder().decode(await remote.readFile("new.md")), "only local");
      assert.equal(new TextDecoder().decode(await local.readFile("a.md")), "same a.md");
      assert.equal(previousRecords.size(), 5);
    });
  }

  it("re-pushes a whole vault into an emptied Memo on push-only without prompting", async () => {
    Object.assign(globalThis, {
      window: {
        moment: () => ({
          format: () => "1970-01-01T00:00:00Z",
          toISOString: () => "1970-01-01T00:00:00.000Z",
        }),
      },
    });
    const local = new MemoryFs();
    const remote = new MemoryFs(true);
    const database = {
      syncPlansTbl: new MemoryTable(),
      prevSyncRecordsTbl: new MemoryTable(),
    } as unknown as InternalDBs;
    const names = ["a.md", "b.md", "notes/c.md", "notes/deep/d.md"];
    for (const name of names) {
      await local.writeFile(name, new TextEncoder().encode(name).buffer, 1);
    }
    let confirmed: ProtectModifyDetails | undefined;
    const run = async () => {
      let syncError: Error | undefined;
      await syncer(
        local,
        remote,
        new PlainRemoteFs(remote),
        undefined,
        database,
        "auto",
        "default",
        "test-vault-repush",
        ".obsidian",
        normalizeSettings({
          syncDirection: "incremental_push_only",
          protectModifyPercentage: 50,
        }),
        () => "safety limit reached",
        () => undefined,
        undefined,
        async (_trigger, error) => {
          syncError = error;
        },
        undefined,
        undefined,
        undefined,
        async (details: ProtectModifyDetails) => {
          confirmed = details;
          return false;
        }
      );
      return syncError;
    };

    assert.equal(await run(), undefined);
    remote.clearAll();
    // Stale history says every file was synced, but nothing on Memo is replaced.
    // Nested files need their parent collections recreated before the PUT.
    assert.equal(await run(), undefined);
    assert.equal(confirmed, undefined);
    for (const name of names) {
      assert.equal(new TextDecoder().decode(await remote.readFile(name)), name);
      assert.equal(local.has(name), true);
    }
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
