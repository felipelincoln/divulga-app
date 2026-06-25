// Anti-SSRF — blocks private/loopback/link-local/metadata IPs, validates content-type,
// size, dimensions, aspect ratio and the redirect cap.

import { describe, expect, it } from "vitest";

import {
  fetchSecureThumbnail,
  isPrivateIp,
  hostInAllowlist,
  readDimensions,
  resolveSecureIp,
  validatePublicUrl,
  type Fetcher,
  type FetchResponse,
} from "./anti-ssrf.js";
import { ShopeeError } from "./types.js";

// Valid JPEG with planted dims (SOI + SOF0 + EOI) — reuses the fake's generator.
function jpeg(width: number, height: number): Buffer {
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof0, Buffer.from([0xff, 0xd9])]);
}

const okImg = (body: Buffer): FetchResponse => ({ status: 200, contentType: "image/jpeg", body });

describe("isPrivateIp", () => {
  it("blocks loopback / private / link-local / metadata / CGNAT", () => {
    for (const ip of [
      "127.0.0.1", "10.0.0.1", "172.16.5.5", "192.168.1.1",
      "169.254.169.254", // AWS/GCP metadata
      "100.64.0.1", "0.0.0.0", "224.0.0.1", "240.0.0.1",
      "::1", "fe80::1", "fc00::1", "fd12::1", "::ffff:127.0.0.1",
    ]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it("allows public IP", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "203.0.113.7", "2001:4860:4860::8888"]) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });
});

describe("resolveSecureIp", () => {
  it("rejects host that resolves to metadata (169.254.169.254)", async () => {
    await expect(resolveSecureIp("evil.shopee.com.br", async () => ["169.254.169.254"])).rejects.toThrow(
      ShopeeError,
    );
  });

  it("rejects if ANY of the host's IPs is private (anti round-robin rebinding)", async () => {
    await expect(
      resolveSecureIp("mixed.shopee.com.br", async () => ["1.2.3.4", "10.0.0.5"]),
    ).rejects.toThrow(/IP privado/);
  });

  it("accepts a 100% public host", async () => {
    await expect(resolveSecureIp("ok.shopee.com.br", async () => ["1.2.3.4"])).resolves.toBe("1.2.3.4");
  });
});

describe("validatePublicUrl / allowlist", () => {
  it("http(s) only", () => {
    expect(() => validatePublicUrl("file:///etc/passwd")).toThrow(ShopeeError);
    expect(() => validatePublicUrl("ftp://shopee.com.br/x")).toThrow(ShopeeError);
  });
  it("host not in allowlist is rejected", () => {
    expect(() => validatePublicUrl("https://evil.example.com/x.jpg")).toThrow(/allowlist/);
  });
  it("accepts the Shopee CDN", () => {
    expect(hostInAllowlist("down-br.img.susercontent.com")).toBe(true);
    expect(() => validatePublicUrl("https://down-br.img.susercontent.com/file/x.jpg")).not.toThrow();
  });
});

describe("readDimensions", () => {
  it("reads JPEG", () => {
    expect(readDimensions(jpeg(600, 400))).toEqual({ width: 600, height: 400 });
  });
  it("reads PNG", () => {
    const png = Buffer.alloc(24);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    png.writeUInt32BE(800, 16);
    png.writeUInt32BE(600, 20);
    expect(readDimensions(png)).toEqual({ width: 800, height: 600 });
  });
});

describe("fetchSecureThumbnail — full flow", () => {
  const dns = async () => ["1.2.3.4"];

  it("blocks private IP BEFORE any fetch", async () => {
    let fetched = false;
    const fetch: Fetcher = async () => {
      fetched = true;
      return okImg(jpeg(600, 600));
    };
    await expect(
      fetchSecureThumbnail("https://shopee.com.br/img.jpg", { dns: async () => ["10.0.0.9"], fetch }),
    ).rejects.toThrow(/IP privado/);
    expect(fetched).toBe(false);
  });

  it("success: valid 600×600 image", async () => {
    const fetch: Fetcher = async () => okImg(jpeg(600, 600));
    const t = await fetchSecureThumbnail("https://shopee.com.br/img.jpg", { dns, fetch });
    expect(t.width).toBe(600);
    expect(t.contentType).toBe("image/jpeg");
  });

  it("rejects non-image content-type", async () => {
    const fetch: Fetcher = async () => ({ status: 200, contentType: "text/html", body: Buffer.from("<html>") });
    await expect(fetchSecureThumbnail("https://shopee.com.br/x", { dns, fetch })).rejects.toThrow(/content-type/);
  });

  it("rejects image above the byte cap", async () => {
    const big = Buffer.concat([jpeg(600, 600), Buffer.alloc(700 * 1024)]);
    const fetch: Fetcher = async () => okImg(big);
    await expect(fetchSecureThumbnail("https://shopee.com.br/x", { dns, fetch })).rejects.toThrow(/cap/);
  });

  it("rejects dimension below the minimum (≥300px)", async () => {
    const fetch: Fetcher = async () => okImg(jpeg(100, 100));
    await expect(fetchSecureThumbnail("https://shopee.com.br/x", { dns, fetch })).rejects.toThrow(/minimum/);
  });

  it("rejects aspect ratio > 4:1", async () => {
    const fetch: Fetcher = async () => okImg(jpeg(2000, 300));
    await expect(fetchSecureThumbnail("https://shopee.com.br/x", { dns, fetch })).rejects.toThrow(/aspect/);
  });

  it("follows redirect revalidating the host at each hop; leaves the allowlist → rejects", async () => {
    const fetch: Fetcher = async (url) => {
      if (url.includes("shopee.com.br/start")) {
        return { status: 302, location: "https://evil.example.com/x.jpg" };
      }
      return okImg(jpeg(600, 600));
    };
    await expect(
      fetchSecureThumbnail("https://shopee.com.br/start", { dns, fetch }),
    ).rejects.toThrow(/allowlist/);
  });

  it("blows past the redirect cap", async () => {
    let n = 0;
    const fetch: Fetcher = async () => {
      n++;
      return { status: 302, location: `https://shopee.com.br/hop${n}` };
    };
    await expect(
      fetchSecureThumbnail("https://shopee.com.br/hop0", { dns, fetch }),
    ).rejects.toThrow(/redirects/);
  });
});
