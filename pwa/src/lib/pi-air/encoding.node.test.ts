import { expect, test } from "vitest";
import { decodeBase64, encodeBase64, managedRelayWebSocketUrl, toWebSocketUrl } from "./encoding";

test("encodes and decodes standard and URL-safe base64", () => {
  const bytes = new Uint8Array([0xfb, 0xef, 0xff]);
  expect(encodeBase64(bytes)).toBe("++//"); expect(encodeBase64(bytes, "url")).toBe("--__");
  expect(decodeBase64("++//", "standard")).toEqual(bytes); expect(decodeBase64("--__", "url")).toEqual(bytes);
});
test("converts HTTP relay URLs to WebSocket URLs", () => {
  expect(toWebSocketUrl("http://relay.example.test/path")).toBe("ws://relay.example.test/path");
  expect(toWebSocketUrl("https://relay.example.test/path")).toBe("wss://relay.example.test/path");
  expect(() => toWebSocketUrl("ftp://relay.example.test")).toThrow();
});

test("managed Relay accepts only the canonical same-origin WebSocket path for that positive build", () => {
  const origin = "https://air.example.test";
  const expected = "wss://air.example.test/relay/12/";
  expect(managedRelayWebSocketUrl(expected, 12, origin)).toBe(expected);
  expect(managedRelayWebSocketUrl("ws://127.0.0.1:3000/relay/12/", 12, "http://127.0.0.1:3000")).toBe("ws://127.0.0.1:3000/relay/12/");
  for (const value of ["", expected.replace("wss:", "https:"), expected.replace("wss:", "ws:"), expected.replace("air.", "other."),
    expected.replace(".test/", ".test:3000/"), expected.replace("air.", "owner@air."), `${expected}?x=1`, `${expected}#x`,
    expected.replace("12", "012"), expected.replace("12/", "12"), expected.replace("12", "11"), expected.replace("relay/", "a/../relay/")]) {
    expect(() => managedRelayWebSocketUrl(value, 12, origin), value).toThrow("Invalid managed Relay URL");
  }
  expect(() => managedRelayWebSocketUrl("wss://air.example.test/relay/0/", 0, origin)).toThrow("Invalid managed Relay URL");
});
