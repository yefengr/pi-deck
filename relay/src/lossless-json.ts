import { JsonScanner } from "@pi-air/protocol/outer";

export class JsonNumberToken {
  constructor(readonly source: string) {}
}

type ReviverContext = { source?: string };
type ParseWithContext = (text: string, reviver: (this: unknown, key: string, value: unknown, context: ReviverContext) => unknown) => unknown;
type JsonWithRaw = typeof JSON & { rawJSON(source: string): unknown };

export function parseStrictJson(text: string): unknown {
  new JsonScanner(text).scan();
  const parseWithContext = JSON.parse as ParseWithContext;
  return parseWithContext(text, (_key, value, context) => {
    if (typeof value !== "number") return value;
    if (context.source === undefined) throw new SyntaxError("JSON number source is unavailable");
    return new JsonNumberToken(context.source);
  });
}

export function stringifyWire(value: unknown): string {
  const json = JSON as JsonWithRaw;
  return JSON.stringify(value, (_key, current: unknown) => {
    if (typeof current === "bigint") return json.rawJSON(current.toString());
    if (current instanceof JsonNumberToken) return json.rawJSON(current.source);
    return current;
  });
}
