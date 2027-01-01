import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A certificate that its maker signed itself, as a TV has one. Made anew, so no key is in the repo. */
export function createCertificate(address = "127.0.0.1"): { key: string; cert: string } {
  const folder = mkdtempSync(join(tmpdir(), "image-frame-"));
  const [key, cert] = [join(folder, "key.pem"), join(folder, "cert.pem")];
  try {
    const options = [
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
    ];
    const about = ["-subj", "/CN=test", "-addext", `subjectAltName=IP:${address},DNS:localhost`];
    const files = ["-days", "2", "-keyout", key, "-out", cert];
    execFileSync("openssl", ["req", ...options, ...about, ...files], { stdio: "pipe" });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
