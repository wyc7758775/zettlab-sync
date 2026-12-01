import { Queue } from "@fyears/tsqueue";
import type { FileStat } from "webdav";
import {
  getNodeModulesParentFolder,
  shouldIgnoreNodeModulesPath,
} from "./pathFilters";

export type WebdavDirectoryLister = (path: string) => Promise<FileStat[]>;

export const stripLeadingWebdavPath = (path: string): string => {
  let normalized = path;
  while (normalized.startsWith("/..")) {
    normalized = normalized.slice("/..".length);
  }
  return normalized;
};

export const getWebdavRelativePath = (
  fileOrFolderPath: string,
  remoteBaseDir: string
): string => {
  const strippedPath = stripLeadingWebdavPath(fileOrFolderPath);
  if (
    !(
      strippedPath === `/${remoteBaseDir}` ||
      strippedPath.startsWith(`/${remoteBaseDir}/`)
    )
  ) {
    throw Error(
      `"${fileOrFolderPath}" after stripping doesn't starts with "/${remoteBaseDir}/"`
    );
  }
  return strippedPath.slice(`/${remoteBaseDir}/`.length);
};

export class DirectoryListingUnavailable extends Error {
  constructor() {
    super("Remote directory listing unavailable (503)");
  }
}

function isUnavailable(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 503;
}

async function retryUnavailable(path: string, list: WebdavDirectoryLister): Promise<FileStat[]> {
  for (const delay of [500, 1000]) {
    await new Promise(resolve => setTimeout(resolve, delay));
    try {
      return await list(path);
    } catch (error) {
      if (!isUnavailable(error)) throw error;
    }
  }
  throw new DirectoryListingUnavailable();
}

export const walkWebdavTree = async (
  remoteBaseDir: string,
  listDirectory: WebdavDirectoryLister,
  ignoreNodeModules: boolean,
  validateListing?: (listing: FileStat[]) => void,
  preserveFolder?: (path: string) => void
): Promise<FileStat[]> => {
  const contents: FileStat[] = [];
  const queue = new Queue([`/${remoteBaseDir}`]);

  const collect = (path: string, listing: FileStat[]) => {
    const entries = listing.filter(entry => stripLeadingWebdavPath(entry.filename) !== path);
    validateListing?.(entries);
    for (const entry of entries) {
      const relativePath = getWebdavRelativePath(entry.filename, remoteBaseDir);
      if (shouldIgnoreNodeModulesPath(relativePath, ignoreNodeModules)) {
        const parentFolder = getNodeModulesParentFolder(relativePath);
        if (parentFolder) preserveFolder?.(parentFolder);
        continue;
      }
      contents.push(entry);
      if (entry.type === "directory") {
        queue.push(stripLeadingWebdavPath(entry.filename));
      }
    }
  };

  let batchSize = 2;
  while (queue.length > 0) {
    const paths = Array.from({ length: Math.min(batchSize, queue.length) }, () => queue.pop()!);
    // Drain in-flight reads before retrying or releasing the caller's sync lock.
    const results = await Promise.allSettled(paths.map(async path => listDirectory(path)));
    for (const result of results) {
      if (result.status === "rejected" && !isUnavailable(result.reason)) throw result.reason;
    }
    for (const [index, result] of results.entries()) {
      const path = paths[index];
      if (result.status === "fulfilled") {
        collect(path, result.value);
      } else {
        batchSize = 1;
        collect(path, await retryUnavailable(path, listDirectory));
      }
    }
  }

  return contents;
};
