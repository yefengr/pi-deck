const PRODUCT_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-rc\.([1-9][0-9]*))?$/;

type ProductVersion = { major: number; minor: number; patch: number; rc?: number };

export function parseProductVersion(value: string): ProductVersion {
  const match = typeof value === "string" ? PRODUCT_VERSION.exec(value) : null;
  if (!match || match[0] !== value) throw new Error("Invalid product version");

  const [, rawMajor, rawMinor, rawPatch, rawRc] = match;
  const major = Number(rawMajor);
  const minor = Number(rawMinor);
  const patch = Number(rawPatch);
  const rc = rawRc === undefined ? undefined : Number(rawRc);
  if (![major, minor, patch].every(Number.isSafeInteger) || (rc !== undefined && !Number.isSafeInteger(rc))) {
    throw new Error("Invalid product version");
  }
  return rc === undefined ? { major, minor, patch } : { major, minor, patch, rc };
}

export function compareProductVersions(a: string, b: string): number {
  const left = parseProductVersion(a);
  const right = parseProductVersion(b);
  const core = left.major - right.major || left.minor - right.minor || left.patch - right.patch;
  if (core !== 0) return core;
  if (left.rc === right.rc) return 0;
  if (left.rc === undefined) return 1;
  if (right.rc === undefined) return -1;
  return left.rc - right.rc;
}
