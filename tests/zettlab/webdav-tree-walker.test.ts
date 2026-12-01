import assert from "node:assert/strict";
import { describe, it } from "mocha";
import {
  DirectoryListingUnavailable,
  getWebdavRelativePath,
  stripLeadingWebdavPath,
  walkWebdavTree,
} from "../../src/webdavTreeWalker";
import type { FileStat } from "webdav";

describe("WebDAV tree path normalization", () => {
  it("normalizes server paths relative to the vault without matching the vault name", () => {
    assert.equal(stripLeadingWebdavPath("/../vault/notes"), "/vault/notes");
    assert.equal(
      getWebdavRelativePath(
        "/node_modules-vault/skills/demo/node_modules/pkg",
        "node_modules-vault"
      ),
      "skills/demo/node_modules/pkg"
    );
    assert.throws(() =>
      getWebdavRelativePath("/another-vault/node_modules", "vault")
    );
  });

  it("uses two concurrent reads until a 503, drains the batch, then finishes serially", async () => {
    const calls: string[] = [];
    const overlaps: number[] = [];
    let active = 0;
    const result = await walkWebdavTree("vault", async path => {
      overlaps.push(++active);
      calls.push(path);
      if (path === "/vault/b") await new Promise(resolve => setTimeout(resolve, 10));
      else await Promise.resolve();
      active--;
      if (path === "/vault") return ["a", "b", "c", "d"].map(name => ({
        filename: "/vault/" + name, type: "directory"
      } as FileStat));
      if (path === "/vault/a" && calls.filter(p => p === path).length === 1) {
        throw Object.assign(new Error("busy"), { status: 503 });
      }
      return [{ filename: path + "/note.md", type: "file" } as FileStat];
    }, true);
    assert.deepEqual(calls, ["/vault", "/vault/a", "/vault/b", "/vault/a", "/vault/c", "/vault/d"]);
    assert.deepEqual(overlaps, [1, 1, 2, 1, 1, 1]);
    assert.deepEqual(result.filter(entry => entry.type === "file").map(entry => entry.filename),
      ["a", "b", "c", "d"].map(name => "/vault/" + name + "/note.md"));
  });

  it("propagates a sibling authorization error before retrying any 503", async () => {
    const calls: string[] = [];
    const denied = Object.assign(Error("denied"), { status: 403 });
    await assert.rejects(walkWebdavTree("vault", async path => {
      calls.push(path);
      if (path === "/vault") return ["busy", "denied"].map(name => ({
        filename: "/vault/" + name, type: "directory"
      } as FileStat));
      if (path.endsWith("/denied")) throw denied;
      throw Object.assign(Error("busy"), { status: 503 });
    }, true), error => error === denied);
    assert.deepEqual(calls, ["/vault", "/vault/busy", "/vault/denied"]);
  });

  it("ends persistent 503 scans after three reads and immediately propagates other errors", async () => {
    for (const status of [401, 503]) {
      let calls = 0;
      const scan = walkWebdavTree("vault", async () => {
        calls++;
        throw Object.assign(new Error("DAV"), { status });
      }, true);
      await assert.rejects(scan, status === 503 ? DirectoryListingUnavailable : /DAV/);
      assert.equal(calls, status === 503 ? 3 : 1);
    }
  });

  it("reports the visible parent of a pruned node_modules subtree", async () => {
    const preservedFolders: string[] = [];
    const result = await walkWebdavTree(
      "vault",
      async (path) =>
        path === "/vault"
          ? ([
              { filename: "/vault/skills", type: "directory" },
            ] as FileStat[])
          : ([
              {
                filename: "/vault/skills/node_modules",
                type: "directory",
              },
            ] as FileStat[]),
      true,
      undefined,
      (path) => preservedFolders.push(path)
    );

    assert.deepEqual(
      result.map((entry) => entry.filename),
      ["/vault/skills"]
    );
    assert.deepEqual(preservedFolders, ["skills/"]);
  });
});
