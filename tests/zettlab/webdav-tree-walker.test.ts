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

  it("retries only the failed directory and never overlaps listings", async () => {
    const calls: string[] = [];
    let active = 0;
    await walkWebdavTree("vault", async path => {
      assert.equal(++active, 1);
      calls.push(path);
      await Promise.resolve();
      active--;
      if (path === "/vault") return ["a", "b"].map(name => ({
        filename: "/vault/" + name, type: "directory"
      } as FileStat));
      if (path === "/vault/b" && calls.filter(p => p === path).length === 1) {
        throw Object.assign(new Error("busy"), { status: 503 });
      }
      return [];
    }, true);
    assert.deepEqual(calls, ["/vault", "/vault/a", "/vault/b", "/vault/b"]);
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
