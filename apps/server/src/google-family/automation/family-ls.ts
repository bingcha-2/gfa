import { request } from "node:https";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type LSResult =
  | "OK"
  | "DISABLED"
  | "VERIFY"
  | "RESTRICTED"
  | "QUOTA"
  | "ERROR"
  | "PROXY";

// Pin the host helper's private certificate. Only a short-lived Google token
// crosses the Docker boundary. The refresh token stays in the server.
export async function checkViaLanguageServer(
  proxy: string,
  token: string,
  expires: number,
  model: "gemini-3-flash",
  signal: AbortSignal,
): Promise<LSResult> {
  const dir = process.env.ROSETTA_DATA_DIR;
  if (!dir) throw new Error("Language Server not configured");
  const { port, auth, cert } = JSON.parse(
    readFileSync(resolve(dir, "../family-ls.json"), "utf8"),
  );
  if (!Number.isInteger(port) || !auth || !cert)
    throw new Error("Missing bridge configuration");
  return new Promise((ok, fail) => {
    const req = request(
      {
        hostname: "host.docker.internal",
        port,
        servername: "localhost",
        ca: cert,
        agent: false,
        path: "/check",
        method: "POST",
        signal,
        headers: {
          Authorization: "Bearer " + auth,
          "Content-Type": "application/json",
        },
      },
      (res) => {
        let body = "";
        res.on("error", fail);
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 1024) res.destroy(new Error("Bad response"));
        });
        res.on("end", () => {
          try {
            const result = JSON.parse(body);
            if (
              res.statusCode !== 200 ||
              ![
                "OK",
                "DISABLED",
                "VERIFY",
                "RESTRICTED",
                "QUOTA",
                "ERROR",
                "PROXY",
              ].includes(result)
            )
              throw new Error("Invalid LS result");
            ok(result);
          } catch (err) {
            fail(err);
          }
        });
      },
    );
    req.on("error", fail);
    req.end(JSON.stringify({ proxy, token, expires, model }));
  });
}
