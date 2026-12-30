import { expect, it } from "vitest";
import { addressKey } from "../src/admit-shard.ts";

it("ipKey: an IPv4 address, or the /64 of an IPv6 one, however it is spelled", () => {
  const of = { "192.0.2.7": "192.0.2.7", "::ffff:192.0.2.7": "192.0.2.7", "2001:db8:1:2::": "2001:db8:1:2::/64", "2001:0DB8:1:2:ffff:0:0:27": "2001:db8:1:2::/64", "2001:db8::1": "2001:db8:0:0::/64", "::1": "0:0:0:0::/64", "a:b": "unknown", "": "unknown" };
  expect(Object.fromEntries(Object.keys(of).map((ip) => [ip, addressKey(ip)]))).toEqual(of);
  expect(addressKey(null)).toBe("unknown");
});
