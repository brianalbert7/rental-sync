/**
 * A certificate authority and one server certificate for the lab, made with
 * Node's own crypto, so the image needs no OpenSSL.
 *
 * Node can sign but has no API to build an X.509 certificate, so this writes
 * the few DER structures a certificate needs (RFC 5280) by hand. Keys are
 * ECDSA P-256. Lab use only: the CA is made fresh for each lab and trusted by
 * nothing but the lab's own worker.
 */

import {
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";

// --- DER, only what certificates need.

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const tlv = (tag: number, body: Buffer) =>
  Buffer.concat([Buffer.from([tag]), length(body.length), body]);
const sequence = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const explicit = (n: number, body: Buffer) => tlv(0xa0 + n, body);
const octets = (body: Buffer) => tlv(0x04, body);
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, "utf8"));
const bits = (body: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), body]));
const boolean = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0]));

function integer(value: Buffer): Buffer {
  // Positive: a leading 0 if the top bit is set.
  return tlv(
    0x02,
    value[0] !== undefined && value[0] & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value,
  );
}

function oid(dotted: string): Buffer {
  const [a = 0, b = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [a * 40 + b];
  for (const part of rest) {
    const chunk = [part & 0x7f];
    for (let value = part >> 7; value > 0; value >>= 7) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function time(at: Date): Buffer {
  // UTCTime up to 2049, as RFC 5280 requires.
  const text = at.toISOString().replace(/[-:T]/g, "").slice(2, 14);
  return tlv(0x17, Buffer.from(`${text}Z`, "ascii"));
}

const name = (common: string) => sequence(set(sequence(oid("2.5.4.3"), utf8(common))));
const ecdsaWithSha256 = sequence(oid("1.2.840.10045.4.3.2"));

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return sequence(oid(id), ...(critical ? [boolean(true)] : []), octets(value));
}

// --- Certificates.

export interface Issued {
  readonly cert: string;
  readonly key: string;
}

interface Request {
  readonly subject: string;
  readonly issuer: string;
  readonly publicKey: KeyObject;
  readonly signer: KeyObject;
  readonly days: number;
  readonly authority: boolean;
  readonly dnsName?: string;
  readonly now: Date;
}

function certificate(request: Request): string {
  const spki = request.publicKey.export({ type: "spki", format: "der" });
  const extensions = [
    extension("2.5.29.19", true, sequence(...(request.authority ? [boolean(true)] : []))),
    // keyCertSign and cRLSign for the CA; digitalSignature for the server.
    extension(
      "2.5.29.15",
      true,
      request.authority ? tlv(0x03, Buffer.from([1, 0x06])) : tlv(0x03, Buffer.from([7, 0x80])),
    ),
  ];
  if (request.dnsName) {
    extensions.push(
      extension("2.5.29.17", false, sequence(tlv(0x82, Buffer.from(request.dnsName, "ascii")))),
      extension("2.5.29.37", false, sequence(oid("1.3.6.1.5.5.7.3.1"))),
    );
  }
  // Positive, and with its top byte not 0, so DER needs no leading zero byte.
  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))), // version 3
    integer(serial),
    ecdsaWithSha256,
    name(request.issuer),
    sequence(
      time(new Date(request.now.getTime() - 60_000)),
      time(new Date(request.now.getTime() + request.days * 86_400_000)),
    ),
    name(request.subject),
    spki,
    explicit(3, sequence(...extensions)),
  );
  const signature = sign("sha256", tbs, request.signer);
  const der = sequence(tbs, ecdsaWithSha256, bits(signature));
  const base64 = der.toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE-----\n${base64.trimEnd()}\n-----END CERTIFICATE-----\n`;
}

const pem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();

/** A CA, and a certificate for `dnsName` signed by it. */
export function labCertificates(dnsName: string, days = 30, now = new Date()) {
  const ca = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const server = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const authority: Issued = {
    cert: certificate({
      subject: "Rental Sync lab CA",
      issuer: "Rental Sync lab CA",
      publicKey: ca.publicKey,
      signer: ca.privateKey,
      days,
      authority: true,
      now,
    }),
    key: pem(ca.privateKey),
  };
  const site: Issued = {
    cert: certificate({
      subject: dnsName,
      issuer: "Rental Sync lab CA",
      publicKey: createPublicKey(server.privateKey),
      signer: ca.privateKey,
      days,
      authority: false,
      dnsName,
      now,
    }),
    key: pem(server.privateKey),
  };
  return { authority, site };
}
