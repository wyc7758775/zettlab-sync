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

async function listWithRetry(path: string, list: WebdavDirectoryLister): Promise<FileStat[]> {
  for (const delay of [0, 500, 1000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      return await list(path);
    } catch (error) {
      if ((error as { status?: number } | null)?.status !== 503) throw error;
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

  while (queue.length > 0) {
    const path = queue.pop()!;
    const listing = await listWithRetry(path, listDirectory);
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
  }

  return contents;
};
