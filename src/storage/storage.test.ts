import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { crc32 } from "node:zlib";
import { r2Storage, type StorageConfig } from "./config.ts";
import { createStorage } from "./storage.ts";

const config: StorageConfig = r2Storage({
  accountId: "acct",
  bucket: "media",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret",
  publicBaseUrl: "https://media.example.com",
});

type Sent = { method: string; url: URL; headers: Headers; body: string };

/** Presigning and signing run for real, offline. `fetch` records each request and answers from a script:
 *  XML for a 200, or a Response. */
function fakeBucket(answer: (request: Sent, count: number) => string | Response = () => "") {
  const sent: Sent[] = [];
  mock.method(globalThis, "fetch", async (request: Request) => {
    sent.push({
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
      body: await request.text(),
    });
    const answered = answer(sent.at(-1) as Sent, sent.length);
    return typeof answered === "string" ? new Response(answered) : answered;
  });
  return sent;
}

afterEach(() => mock.restoreAll());

const listing = (keys: string[], next?: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>media</Name><IsTruncated>${Boolean(next)}</IsTruncated>${keys
    .map((key) => `<Contents><Key>${key}</Key><Size>1</Size><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>`)
    .join("")}${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`;

const deletedKeys = (request: Sent | undefined) =>
  [...(request?.body ?? "").matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) => match[1]);

test("presignUploads signs one PUT per file in a fresh folder, with the immutable cache header", async () => {
  const storage = createStorage(config);
  const { folder, uploads } = await storage.presignUploads({
    filename: "Reel.mov",
    files: [
      { name: "original.mov", contentType: "video/quicktime" },
      { name: "../720p-3b91c0de.mp4", contentType: "video/mp4" },
    ],
  });

  assert.match(folder, /^videos\/reel-\d{13}-[a-z0-9]{8}$/);
  assert.deepEqual(
    uploads.map((upload) => [upload.name, upload.key, upload.publicUrl]),
    [
      ["original.mov", `${folder}/original.mov`, `https://media.example.com/${folder}/original.mov`],
      ["../720p-3b91c0de.mp4", `${folder}/720p-3b91c0de.mp4`, `https://media.example.com/${folder}/720p-3b91c0de.mp4`],
    ]
  );

  const signed = new URL(uploads[0]?.uploadUrl ?? "");
  assert.equal(signed.searchParams.get("X-Amz-Expires"), "3600");
  assert.ok(signed.searchParams.get("X-Amz-Signature"));
  assert.deepEqual(signed.searchParams.get("X-Amz-SignedHeaders")?.split(";"), ["cache-control", "content-type", "host"]);
  assert.equal(signed.searchParams.has("x-amz-checksum-crc32"), false);
  assert.equal(signed.host, "media.acct.r2.cloudflarestorage.com");
  assert.ok(signed.pathname.endsWith(`/${folder}/original.mov`));
});

test("presignDownload accepts a key or a public URL, even under a base path, and forces a named download", async () => {
  const storage = createStorage({ ...config, publicBaseUrl: "https://cdn.example.com/site/" });
  const key = "videos/amadee-1755000000000-k3j9x2ab/720p-3b91c0de.mp4";

  for (const input of [key, `/${key}`, `https://cdn.example.com/site/${key}?v=1`]) {
    const url = await storage.presignDownload(input);
    const signed = new URL(url);
    assert.ok(!url.includes("+"), "a space in the query is %20, which is how it was signed");
    assert.equal(signed.searchParams.get("X-Amz-Expires"), "300");
    assert.equal(signed.searchParams.get("response-content-disposition"), 'attachment; filename="amadee-720p-3b91c0de.mp4"');
    assert.ok(signed.pathname.endsWith(`/${key}`));
  }
});

test("presignDownload refuses keys outside the prefix and URLs under another base", async () => {
  const storage = createStorage(config);

  await assert.rejects(storage.presignDownload("secrets/a.mp4"), /Invalid object key/);
  await assert.rejects(storage.presignDownload("videos/"), /Invalid object key/);
  await assert.rejects(storage.presignDownload("videos/a/"), /Invalid object key/);
  await assert.rejects(storage.presignDownload("videos/../x.mp4"), /Invalid object key/);
  await assert.rejects(
    storage.presignDownload("https://elsewhere.example.com/videos/a/b.mp4"),
    /not under the storage's public base/
  );
});

test("presigned URLs put the bucket in the path when asked to, or when it cannot be a subdomain", async () => {
  const key = "videos/a/original.mp4";
  const urlFor = async (overrides: Partial<StorageConfig>) => {
    const { origin, pathname } = new URL(await createStorage({ ...config, ...overrides }).presignDownload(key));
    return origin + pathname;
  };

  assert.equal(await urlFor({ endpoint: "http://localhost:9000", forcePathStyle: true }), `http://localhost:9000/media/${key}`);
  assert.equal(await urlFor({ endpoint: "http://127.0.0.1:9000" }), `http://127.0.0.1:9000/media/${key}`);
  assert.equal(await urlFor({ bucket: "my.media" }), `https://acct.r2.cloudflarestorage.com/my.media/${key}`);
  assert.equal(await urlFor({ endpoint: "https://s3.example.com/" }), `https://media.s3.example.com/${key}`);
});

test("listAssets pages through the prefix and stops at the limit", async () => {
  const pages = [
    listing(["videos/a/original.mp4"], "t1+/=="),
    listing(["videos/b/original.mp4"], "t2"),
    listing(["videos/c/original.mp4"]),
  ];
  const sent = fakeBucket((_request, count) => pages[count - 1] ?? "");
  const storage = createStorage({ ...config, keyPrefix: "/videos" });

  const assets = await storage.listAssets();
  assert.equal(assets.length, 3);
  assert.equal(assets[0]?.bytes, 1);
  assert.equal(assets[0]?.updatedAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(
    sent.map(({ method, url }) => [method, url.host, url.searchParams.get("prefix"), url.searchParams.get("continuation-token")]),
    [
      ["GET", "media.acct.r2.cloudflarestorage.com", "videos/", null],
      ["GET", "media.acct.r2.cloudflarestorage.com", "videos/", "t1+/=="],
      ["GET", "media.acct.r2.cloudflarestorage.com", "videos/", "t2"],
    ]
  );
  assert.match(
    sent[0]?.headers.get("authorization") ?? "",
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request/
  );

  sent.length = 0;
  assert.equal((await storage.listAssets({ limit: 2 })).length, 2);
  assert.equal(sent.length, 2);
});

test("keys come out of the listing decoded and go into a delete encoded", async () => {
  const sent = fakeBucket(({ method }) => (method === "GET" ? listing(["videos/a/Tom &amp; &quot;J&#34;&#x3c;.mp4"]) : ""));

  await createStorage(config).deleteAsset("videos/a");
  assert.deepEqual(deletedKeys(sent[1]), ["videos/a/Tom &#38; &#34;J&#34;&#60;.mp4"]);
});

test("deleteAsset lists the whole folder and deletes it in batches of 1000", async () => {
  const keys = Array.from({ length: 1500 }, (_, index) => `videos/a-1-b/file-${index}.mp4`);
  const sent = fakeBucket(({ method, url }) => {
    if (method !== "GET") {
      return "<DeleteResult></DeleteResult>";
    }

    return url.searchParams.has("continuation-token") ? listing(keys.slice(1000)) : listing(keys.slice(0, 1000), "t");
  });

  assert.deepEqual(await createStorage(config).deleteAsset("videos/a-1-b/"), { deleted: 1500 });
  const deletes = sent.filter(({ method }) => method === "POST");
  assert.deepEqual(
    deletes.map((request) => deletedKeys(request).length),
    [1000, 500]
  );
  assert.ok(deletes.every(({ url }) => url.searchParams.has("delete")));
  assert.equal(sent[0]?.url.searchParams.get("prefix"), "videos/a-1-b/");
});

test("a delete carries the CRC32 of its body, which the bucket checks", async () => {
  const sent = fakeBucket();

  await createStorage(config).deleteObjects(["videos/a/720p-1.mp4"]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(sent[0]?.body ?? ""));
  assert.equal(sent[0]?.headers.get("x-amz-checksum-crc32"), crc.toString("base64"));
  assert.match(sent[0]?.headers.get("authorization") ?? "", /SignedHeaders=[^,]*x-amz-checksum-crc32/);
});

test("deleteAsset refuses anything that is not a folder inside the prefix", async () => {
  const sent = fakeBucket();
  const storage = createStorage(config);

  await assert.rejects(storage.deleteAsset(""), /Invalid video id/);
  await assert.rejects(storage.deleteAsset("videos/../other"), /Invalid video id/);
  await assert.rejects(storage.deleteAsset("other/a"), /outside the videos\/ prefix/);
  await assert.rejects(storage.deleteAsset("videos"), /entire videos\/ prefix/);
  await assert.rejects(storage.deleteAsset("videos/"), /entire videos\/ prefix/);
  await assert.rejects(storage.deleteAsset("videosx"), /outside the videos\/ prefix/);
  assert.equal(sent.length, 0);
});

test("deleteAsset surfaces objects the bucket refused to delete", async () => {
  fakeBucket(({ method }) =>
    method === "GET"
      ? listing(["videos/a/original.mp4"])
      : "<DeleteResult><Error><Key>videos/a/original.mp4</Key><Code>AccessDenied</Code></Error></DeleteResult>"
  );

  await assert.rejects(
    createStorage(config).deleteAsset("videos/a"),
    /Could not delete 1 object\(s\): videos\/a\/original.mp4 \(AccessDenied\)/
  );
});

test("a refusal surfaces the bucket's own message and is not tried again", async () => {
  const sent = fakeBucket(
    () => new Response("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", { status: 403 })
  );

  await assert.rejects(createStorage(config).listAssets(), { message: "Access Denied" });
  assert.equal(sent.length, 1);
});

test("a dropped connection and a server error get another try, three in all", async () => {
  const sent = fakeBucket((_request, count) => {
    if (count === 1) {
      throw new TypeError("fetch failed");
    }

    return count === 2 ? new Response("", { status: 503 }) : listing(["videos/a/original.mp4"]);
  });

  assert.equal((await createStorage(config).listAssets()).length, 1);
  assert.equal(sent.length, 3);

  mock.restoreAll();
  const down = fakeBucket(() => new Response("", { status: 503 }));
  await assert.rejects(createStorage(config).listAssets(), { message: "The bucket answered 503." });
  assert.equal(down.length, 3);
});

test("deleteObjects skips keys outside the prefix and sends nothing when none is left", async () => {
  const sent = fakeBucket();
  const storage = createStorage(config);

  await storage.deleteObjects(["other/a.mp4", "videos/", "videos/../x"]);
  assert.equal(sent.length, 0);

  await storage.deleteObjects(["videos/a/720p-1.mp4", "other/a.mp4"]);
  assert.deepEqual(deletedKeys(sent[0]), ["videos/a/720p-1.mp4"]);
});

test("putObject writes bytes with the cache header and refuses keys outside the prefix", async () => {
  const sent = fakeBucket();
  const storage = createStorage(config);
  const body = new Uint8Array([1, 2, 3]);

  assert.deepEqual(await storage.putObject({ key: "videos/a/720p-1.mp4", body, contentType: "video/mp4" }), {
    key: "videos/a/720p-1.mp4",
    publicUrl: "https://media.example.com/videos/a/720p-1.mp4",
    bytes: 3,
  });

  assert.equal(sent[0]?.method, "PUT");
  assert.equal(sent[0]?.url.pathname, "/videos/a/720p-1.mp4");
  assert.equal(sent[0]?.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(sent[0]?.headers.get("content-type"), "video/mp4");
  assert.equal(sent[0]?.body, "\u0001\u0002\u0003");
  await assert.rejects(
    storage.putObject({ key: "elsewhere/a.mp4", body, contentType: "video/mp4" }),
    /outside the videos\/ prefix/
  );
});

test("createStorage checks the config on first use, not when it is created", async () => {
  const storage = createStorage({ ...config, bucket: "", publicBaseUrl: "" });

  assert.equal(typeof storage.publicUrl, "function");
  await assert.rejects(storage.listAssets(), /Video storage is not configured: missing bucket, publicBaseUrl\./);
  assert.throws(() => storage.folderFor("a.mp4"), /missing bucket, publicBaseUrl/);
});

test("the helpers read the configured prefix and base", () => {
  const storage = createStorage({ ...config, keyPrefix: "clips", publicBaseUrl: "https://cdn.example.com/site" });

  assert.match(storage.folderFor("a.mp4"), /^clips\/a-\d+-[a-z0-9]{8}$/);
  assert.equal(storage.publicUrl("clips/a/original.mp4"), "https://cdn.example.com/site/clips/a/original.mp4");
  assert.equal(storage.keyFromPublicUrl("https://cdn.example.com/site/clips/a/original.mp4"), "clips/a/original.mp4");
  assert.equal(storage.keyFromPublicUrl("https://cdn.example.com/clips/a/original.mp4"), null);
});
