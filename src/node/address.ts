/** Which network addresses a feed may be downloaded from: public ones only. */

import { BlockList, isIP } from "node:net";

const refused = new BlockList();

// IANA's special-purpose IPv4 registry, multicast and reserved space.
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this host
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier NAT, and some clouds' internal services
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, including cloud metadata at 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // old 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
  ["168.63.129.16", 32], // Azure's internal service, on a public-looking address
] as const) {
  refused.addSubnet(network, prefix, "ipv4");
}

// Special ranges inside 2000::/3, the only IPv6 space in public use.
for (const [network, prefix] of [
  ["2001::", 23], // protocol assignments, including Teredo, which can carry IPv4
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which carries an IPv4 address
  ["3fff::", 20], // documentation
] as const) {
  refused.addSubnet(network, prefix, "ipv6");
}

const publicIPv6 = new BlockList();
publicIPv6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !refused.check(address, "ipv4");
    case 6:
      // Everything else in IPv6 is refused without listing it: loopback, private,
      // link-local, and IPv4 addresses written as IPv6.
      return publicIPv6.check(address, "ipv6") && !refused.check(address, "ipv6");
    default:
      return false;
  }
}
