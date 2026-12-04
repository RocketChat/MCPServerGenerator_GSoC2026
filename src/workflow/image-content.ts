import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request } from "node:https";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;
const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function isPublicAddress(address: string, family: number): boolean {
  if (family === 4) {
    const [a, b] = address.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 2 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) ||
      a >= 224
    );
  }
  const normalized = address.toLowerCase();
  // Only globally routable unicast addresses are accepted. This excludes
  // loopback, link-local, unique-local, multicast, and IPv4-mapped addresses.
  return (
    /^[23][0-9a-f]{0,3}:/.test(normalized) &&
    !normalized.startsWith("2001:db8:")
  );
}

export async function fetchImageContent(rawUrl: string): Promise<{
  type: "image";
  data: string;
  mimeType: string;
}> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Sampling image URL must be an absolute HTTPS URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost") ||
    url.hostname.endsWith(".local") ||
    url.hostname === "metadata.google.internal" ||
    isIP(url.hostname)
  ) {
    throw new Error(
      "Sampling images must use a public HTTPS host without credentials.",
    );
  }

  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (
    !addresses.length ||
    addresses.some(({ address, family }) => !isPublicAddress(address, family))
  ) {
    throw new Error(
      "Sampling image host must resolve only to public IP addresses.",
    );
  }
  const resolved = addresses[0];

  return new Promise((resolve, reject) => {
    const req = request(
      {
        protocol: "https:",
        hostname: resolved.address,
        family: resolved.family,
        servername: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          host: url.host,
          accept: [...ALLOWED_IMAGE_TYPES].join(", "),
        },
        timeout: IMAGE_TIMEOUT_MS,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(
            new Error(
              `Sampling image fetch returned HTTP ${res.statusCode ?? "unknown"}.`,
            ),
          );
          return;
        }
        const mimeType = (res.headers["content-type"] ?? "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        if (!ALLOWED_IMAGE_TYPES.has(mimeType)) {
          res.resume();
          reject(
            new Error(
              `Unsupported sampling image content type "${mimeType || "missing"}".`,
            ),
          );
          return;
        }
        const declaredSize = Number(res.headers["content-length"]);
        if (Number.isFinite(declaredSize) && declaredSize > MAX_IMAGE_BYTES) {
          res.resume();
          reject(new Error("Sampling image exceeds the 5 MiB size limit."));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_IMAGE_BYTES) {
            req.destroy(
              new Error("Sampling image exceeds the 5 MiB size limit."),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({
            type: "image",
            data: Buffer.concat(chunks).toString("base64"),
            mimeType,
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error("Sampling image fetch timed out.")),
    );
    req.on("error", reject);
    req.end();
  });
}
