// Better Auth's client IP (@better-auth/core utils/ip.ts, MIT), without zod.

const IPV4 = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
const IPV6_ALPHABET = /^[0-9a-fA-F:.]+$/;

export const isIPv4 = (ip: string) => IPV4.test(ip);
/** zod's `z.ipv6()`: hex digits, colons and dots only, and a valid bracketed URL host. */
export function isIPv6(ip: string): boolean {
  if (!IPV6_ALPHABET.test(ip)) return false;
  try {
    if (typeof URL.canParse === "function") return URL.canParse(`http://[${ip}]`);
    new URL(`http://[${ip}]`);
    return true;
  } catch {
    return false;
  }
}
export const isValidIP = (ip: string) => isIPv4(ip) || isIPv6(ip);

export function expandIPv6(ipv6: string): string[] {
  if (ipv6.includes("::")) {
    const sides = ipv6.split("::");
    const left = sides[0] ? sides[0].split(":") : [];
    const right = sides[1] ? sides[1].split(":") : [];
    const zeros = Array<string>(8 - left.length - right.length).fill("0000");
    return [...left.map((g) => g.padStart(4, "0")), ...zeros, ...right.map((g) => g.padStart(4, "0"))];
  }
  return ipv6.split(":").map((g) => g.padStart(4, "0"));
}

export function extractIPv4FromMapped(ipv6: string): string | null {
  const lower = ipv6.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.substring(7);
    if (isIPv4(v4)) return v4;
  }
  const parts = ipv6.split(":");
  if (parts.length === 7 && parts[5]?.toLowerCase() === "ffff") {
    const v4 = parts[6];
    if (v4 && isIPv4(v4)) return v4;
  }
  if (lower.includes("::ffff:") || lower.includes(":ffff:")) {
    const g = expandIPv6(ipv6);
    if (g.length === 8 && g[0] === "0000" && g[1] === "0000" && g[2] === "0000" && g[3] === "0000" && g[4] === "0000" && g[5] === "ffff" && g[6] && g[7]) {
      return `${Number.parseInt(g[6].substring(0, 2), 16)}.${Number.parseInt(g[6].substring(2, 4), 16)}.${Number.parseInt(g[7].substring(0, 2), 16)}.${Number.parseInt(g[7].substring(2, 4), 16)}`;
    }
  }
  return null;
}

function normalizeIPv6(ipv6: string, subnetPrefix?: number): string {
  const groups = expandIPv6(ipv6);
  if (subnetPrefix !== undefined && subnetPrefix < 128) {
    let bits = Math.max(0, Math.floor(subnetPrefix));
    return groups
      .map((group) => {
        if (bits <= 0) return "0000";
        if (bits >= 16) {
          bits -= 16;
          return group;
        }
        const masked = Number.parseInt(group, 16) & ((65535 << (16 - bits)) & 65535);
        bits = 0;
        return masked.toString(16).padStart(4, "0");
      })
      .join(":")
      .toLowerCase();
  }
  return groups.join(":").toLowerCase();
}

/** An IPv4 address as it is, also one inside IPv6; of an IPv6 one its subnet (/64), written out. */
export function normalizeIP(ip: string, ipv6Subnet?: number): string {
  if (isIPv4(ip)) return ip.toLowerCase();
  if (!isIPv6(ip)) return ip.toLowerCase();
  const v4 = extractIPv4FromMapped(ip);
  if (v4) return v4.toLowerCase();
  return normalizeIPv6(ip, ipv6Subnet ?? 64);
}
