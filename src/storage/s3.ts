import { AwsClient } from "aws4fetch";
import type { ResolvedStorageConfig } from "./config.ts";
import type { ListedObject } from "./list.ts";

// The five S3 calls the storage makes, signed with Web Crypto and sent with `fetch`. The AWS SDK picks its
// Node or browser build by bundler condition, and a Worker bundle mixes the two and fails on the first call.
// Nothing here needs a Node built-in or a DOM parser, so it runs the same on Node, Workers and the edge.

export type S3 = {
  /** A URL that allows one PUT of this key, with exactly these headers. */
  presignPut(key: string, options: { expiresIn: number; headers: Record<string, string> }): Promise<string>;
  /** A URL that reads this key, answered with this `content-disposition`. */
  presignGet(key: string, options: { expiresIn: number; disposition: string }): Promise<string>;
  /** One page of the keys under a prefix, and the token for the next page when there is one. */
  list(prefix: string, token?: string): Promise<{ objects: ListedObject[]; next?: string }>;
  /** Deletes up to 1000 keys and returns the ones the bucket refused. */
  deleteBatch(keys: string[]): Promise<{ key?: string; reason?: string }[]>;
  put(key: string, body: Uint8Array, headers: Record<string, string>): Promise<void>;
};

const ATTEMPTS = 3;
const RETRY_BASE_MS = 200;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(text: string) {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (match, hex?: string, decimal?: string, name?: string) => {
    if (hex || decimal) {
      return String.fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(decimal));
    }

    return ENTITIES[name?.toLowerCase() ?? ""] ?? match;
  });
}

function encodeXml(text: string) {
  // A carriage return or newline in a key would be normalised by the parser on the other side.
  return text.replace(/[&<>"'\r\n]/g, (character) => `&#${character.charCodeAt(0)};`);
}

/** The text of the first `<name>` in a piece of XML. S3's answers are flat, so no element nests in itself. */
function tag(xml: string, name: string) {
  const found = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
  return found === undefined ? undefined : decodeXml(found);
}

function blocks(xml: string, name: string) {
  return [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((match) => match[1] ?? "");
}

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;

  for (const byte of bytes) {
    crc ^= byte;

    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }

  return (crc ^ 0xffffffff) >>> 0;
}

/** The checksum S3 insists on for a batch delete: the CRC32's four bytes, big-endian, in base64. */
function checksum(bytes: Uint8Array) {
  const crc = crc32(bytes);
  return btoa(String.fromCharCode(crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255));
}

// A bucket name that is not a plain DNS label (one with a dot breaks the certificate), or an endpoint that
// is an address, has no subdomain to put the bucket in.
const DNS_LABEL = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const IP_ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[.*\])$/;

/** The URL every key hangs off, with no trailing slash: the bucket as a subdomain or as the first segment. */
function bucketUrl({ endpoint, bucket, forcePathStyle }: ResolvedStorageConfig) {
  const url = new URL(endpoint);
  const path = url.pathname.replace(/\/+$/, "");

  if (forcePathStyle || !DNS_LABEL.test(bucket) || IP_ADDRESS.test(url.hostname)) {
    return `${url.origin}${path}/${encodeURIComponent(bucket)}`;
  }

  return `${url.protocol}//${bucket}.${url.host}${path}`;
}

function query(params: Record<string, string | undefined>) {
  return Object.entries(params)
    .flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${encodeURIComponent(value)}`]))
    .join("&");
}

export function createS3(config: ResolvedStorageConfig): S3 {
  const { accessKeyId, secretAccessKey, region } = config;
  const client = new AwsClient({ accessKeyId, secretAccessKey, region, service: "s3" });
  const base = bucketUrl(config);
  const objectUrl = (key: string) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;

  async function presign(url: string, method: string, headers?: Record<string, string>) {
    // `allHeaders` signs the content type too, which the signer leaves out on its own.
    const signed = await client.sign(url, { method, headers, aws: { signQuery: true, allHeaders: true } });
    // The query is signed with spaces as %20, and a provider may not read a plus sign as one.
    return signed.url.replace(/\+/g, "%20");
  }

  /** Signs and sends one call, and returns the answer's body. Every call here can be repeated safely, so a
   *  dropped connection, a busy bucket or a server error gets another try. */
  async function send(url: string, init: { method: string; headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> }) {
    for (let attempt = 1; ; attempt++) {
      const last = attempt === ATTEMPTS;

      try {
        const response = await fetch(await client.sign(url, init));
        const text = await response.text();

        if (response.ok) {
          return text;
        }

        if (last || (response.status < 500 && response.status !== 429)) {
          const reason = tag(text, "Message") ?? tag(text, "Code");
          throw new BucketError(reason ?? `The bucket answered ${response.status}.`);
        }
      } catch (error) {
        if (last || error instanceof BucketError) {
          throw error;
        }
      }

      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * 2 ** (attempt - 1)));
    }
  }

  return {
    presignPut(key, { expiresIn, headers }) {
      return presign(`${objectUrl(key)}?${query({ "X-Amz-Expires": String(expiresIn) })}`, "PUT", headers);
    },

    presignGet(key, { expiresIn, disposition }) {
      const params = query({ "X-Amz-Expires": String(expiresIn), "response-content-disposition": disposition });
      return presign(`${objectUrl(key)}?${params}`, "GET");
    },

    async list(prefix, token) {
      const xml = await send(`${base}/?${query({ "list-type": "2", prefix, "continuation-token": token })}`, { method: "GET" });
      const objects = blocks(xml, "Contents").map((entry): ListedObject => {
        const modified = tag(entry, "LastModified");
        return {
          Key: tag(entry, "Key"),
          Size: Number(tag(entry, "Size") ?? 0),
          LastModified: modified ? new Date(modified) : undefined,
        };
      });

      return { objects, next: tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") : undefined };
    },

    async deleteBatch(keys) {
      const objects = keys.map((key) => `<Object><Key>${encodeXml(key)}</Key></Object>`).join("");
      const body = new TextEncoder().encode(
        `<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${objects}<Quiet>true</Quiet></Delete>`
      );
      const headers = {
        "content-type": "application/xml",
        "x-amz-checksum-crc32": checksum(body),
        "x-amz-sdk-checksum-algorithm": "CRC32",
      };
      const xml = await send(`${base}/?delete=`, { method: "POST", headers, body });

      return blocks(xml, "Error").map((entry) => ({
        key: tag(entry, "Key"),
        reason: tag(entry, "Message") ?? tag(entry, "Code"),
      }));
    },

    async put(key, body, headers) {
      await send(objectUrl(key), { method: "PUT", headers, body: body as Uint8Array<ArrayBuffer> });
    },
  };
}

/** The bucket answered, and said no. Trying again would get the same answer. */
class BucketError extends Error {}
