import { parseProductVersion } from "@pi-air/protocol/release";

export const SELECTION_KEY = "air.release.selection";

export type Selection = {
  channel: "preview" | "stable";
  version: string;
  pwa: number;
  host: number;
  cache: number;
  generation: number;
  cacheName: string;
  indexSha256: string;
};

export type StoredSelection = Selection | "legacy" | null;

const selectionFields = ["channel", "version", "pwa", "host", "cache", "generation", "cacheName", "indexSha256"] as const;
const selectionNumbers = ["pwa", "host", "cache", "generation"] as const;

export function selectionChanged(): Error {
  return new Error("本地选择已在其他页面改变，请重新打开应用。");
}

export function invalidStorage(): Error {
  return new Error("本地发布记录或工作区数据无效。");
}

export function validateSelection(value: unknown): Selection {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== selectionFields.length) throw invalidStorage();
  const row = value as Record<string, unknown>;
  if (!selectionFields.every(key => Object.hasOwn(row, key)) || !selectionNumbers.every(key => {
    const number = row[key];
    return typeof number === "number" && Number.isSafeInteger(number) && number > 0;
  })) throw invalidStorage();
  if ((row.channel !== "preview" && row.channel !== "stable") || typeof row.version !== "string"
      || typeof row.cacheName !== "string" || !row.cacheName.trim()
      || typeof row.indexSha256 !== "string" || row.indexSha256.length !== 64 || !/^[0-9a-f]+$/.test(row.indexSha256)
      || /^0+$/.test(row.indexSha256)) throw invalidStorage();
  try {
    if ((row.channel === "preview") !== (parseProductVersion(row.version).rc !== undefined)) throw invalidStorage();
  } catch {
    throw invalidStorage();
  }
  return { ...row } as Selection;
}

export function decodeSetting(row: unknown): Selection | "legacy" {
  if (row === undefined) return "legacy";
  if (!row || typeof row !== "object" || !("value" in row) || typeof row.value !== "string"
      || !("key" in row) || row.key !== SELECTION_KEY) throw invalidStorage();
  try {
    return validateSelection(JSON.parse(row.value));
  } catch {
    throw invalidStorage();
  }
}

export function sameSelection(left: StoredSelection, right: StoredSelection): boolean {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return left === right;
  return selectionFields.every(key => left[key] === right[key]);
}
