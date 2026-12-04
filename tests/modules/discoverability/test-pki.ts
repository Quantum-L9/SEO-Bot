/* L9_META
 * layer: test
 * role: module_test_fixture
 * status: active
 */

/**
 * Throwaway test PKI for the transport checks (F-012). Every key and
 * certificate is generated at test time with the openssl CLI into a temporary
 * directory and never committed. Local TLS servers on 127.0.0.1 serve them by
 * SNI, so a test reaches "www.site.example" without any real host.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, createServer, type Server } from "node:tls";

export interface Pem {
  key: string;
  cert: string;
}

export interface TestCa extends Pem {
  name: string;
  dir: string;
}

const KEY_ARGS = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];

/** openssl from a fixed system location, never resolved through PATH. */
const OPENSSL = ["/usr/bin/openssl", "/usr/local/bin/openssl", "/opt/homebrew/bin/openssl"].find(
  (candidate) => existsSync(candidate),
);

function openssl(args: string[], cwd: string): void {
  if (!OPENSSL) throw new Error("the transport tests need the openssl CLI in /usr/bin");
  execFileSync(OPENSSL, args, { cwd, stdio: "pipe" });
}

/** YYYYMMDDHHMMSSZ, the form `openssl ca -startdate/-enddate` takes. */
function asn1Time(date: Date): string {
  return `${date.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;
}

export class TestPki {
  readonly root = mkdtempSync(join(tmpdir(), "seo-bot-pki-"));
  private counter = 0;

  private nextDir(prefix: string): string {
    this.counter += 1;
    const dir = join(this.root, `${prefix}-${this.counter}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  createCa(name: string): TestCa {
    const dir = this.nextDir("ca");
    openssl(
      [
        "req",
        "-x509",
        ...KEY_ARGS,
        "-keyout",
        "ca.key",
        "-out",
        "ca.crt",
        "-days",
        "3650",
        "-subj",
        `/O=${name}/CN=${name}`,
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      dir,
    );
    mkdirSync(join(dir, "newcerts"));
    writeFileSync(join(dir, "index.txt"), "");
    writeFileSync(join(dir, "serial"), "1000\n");
    return {
      name,
      dir,
      key: readFileSync(join(dir, "ca.key"), "utf8"),
      cert: readFileSync(join(dir, "ca.crt"), "utf8"),
    };
  }

  /** A leaf for `hosts`, signed by `ca`, valid from `notBefore` to `notAfter`. */
  issue(ca: TestCa, hosts: string[], notBefore: Date, notAfter: Date): Pem {
    const dir = this.nextDir("leaf");
    const alt = hosts.map((host, i) => `DNS.${i + 1} = ${host}`).join("\n");
    writeFileSync(
      join(dir, "ca.cnf"),
      [
        "[ ca ]",
        "default_ca = test_ca",
        "[ test_ca ]",
        `database = ${join(ca.dir, "index.txt")}`,
        `new_certs_dir = ${join(ca.dir, "newcerts")}`,
        `serial = ${join(ca.dir, "serial")}`,
        "default_md = sha256",
        "policy = policy_any",
        "unique_subject = no",
        "copy_extensions = none",
        "[ policy_any ]",
        "commonName = supplied",
        "[ leaf_ext ]",
        "basicConstraints = CA:FALSE",
        "keyUsage = digitalSignature",
        "extendedKeyUsage = serverAuth",
        "subjectAltName = @alt",
        "[ alt ]",
        alt,
        "",
      ].join("\n"),
    );
    openssl(
      [
        "req",
        "-new",
        ...KEY_ARGS,
        "-keyout",
        "leaf.key",
        "-out",
        "leaf.csr",
        "-subj",
        `/CN=${hosts[0]}`,
      ],
      dir,
    );
    openssl(
      [
        "ca",
        "-batch",
        "-notext",
        "-config",
        "ca.cnf",
        "-cert",
        join(ca.dir, "ca.crt"),
        "-keyfile",
        join(ca.dir, "ca.key"),
        "-in",
        "leaf.csr",
        "-out",
        "leaf.crt",
        "-startdate",
        asn1Time(notBefore),
        "-enddate",
        asn1Time(notAfter),
        "-extensions",
        "leaf_ext",
      ],
      dir,
    );
    return {
      key: readFileSync(join(dir, "leaf.key"), "utf8"),
      cert: readFileSync(join(dir, "leaf.crt"), "utf8"),
    };
  }

  /** A self-signed leaf: no CA vouches for it. */
  selfSigned(host: string): Pem {
    const dir = this.nextDir("self");
    openssl(
      [
        "req",
        "-x509",
        ...KEY_ARGS,
        "-keyout",
        "leaf.key",
        "-out",
        "leaf.crt",
        "-days",
        "90",
        "-subj",
        `/CN=${host}`,
        "-addext",
        `subjectAltName=DNS:${host}`,
      ],
      dir,
    );
    return {
      key: readFileSync(join(dir, "leaf.key"), "utf8"),
      cert: readFileSync(join(dir, "leaf.crt"), "utf8"),
    };
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

export const days = (n: number, from = new Date()) => new Date(from.getTime() + n * 86_400_000);

/** One TLS server on 127.0.0.1 choosing its certificate by SNI. Close it after the test. */
export async function sniServer(
  byHost: Record<string, Pem>,
): Promise<{ port: number; server: Server }> {
  const contexts = new Map(
    Object.entries(byHost).map(([host, pem]) => [host, createSecureContext(pem)]),
  );
  const [fallback] = Object.values(byHost);
  if (!fallback) throw new Error("sniServer needs at least one certificate");
  const server = createServer(
    {
      ...fallback,
      SNICallback: (servername, callback) => callback(null, contexts.get(servername)),
    },
    (socket) => socket.end(),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, server };
}

export const loopbackLookup = (_hostname: string) => Promise.resolve([{ address: "127.0.0.1" }]);
