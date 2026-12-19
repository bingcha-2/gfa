// Local macOS helper. No arbitrary RPC, prompt, upstream or executable from the caller.
const https = require("node:https");
const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const { run } = require("./runtime.cjs");
const dir = process.env.GFA_DATA_DIR || process.env.HOME + "/.config/gfa-local";
const privateDir = process.env.HOME + "/Library/Application Support/GFA-LS";
const auth = randomBytes(32).toString("hex");
const cert = fs.readFileSync(privateDir + "/cert.pem", "utf8");
let busy = false;
const server = https.createServer(
  { key: fs.readFileSync(privateDir + "/key.pem"), cert },
  async (req, res) => {
    if (
      req.headers.authorization !== "Bearer " + auth ||
      req.method !== "POST" ||
      req.url !== "/check"
    )
      return res.writeHead(403).end();
    if (busy) return res.writeHead(409).end();
    busy = true;
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      let buf = "";
      for await (const chunk of req) {
        buf += chunk;
        if (buf.length > 32768) throw Error();
      }
      const { token, expires, model, proxy, smoke } = JSON.parse(buf);
      if (
        smoke !== true &&
        !(
          typeof token === "string" &&
          token &&
          Number.isSafeInteger(expires) &&
          expires > Date.now() / 1000 + 60 &&
          model === "gemini-3-flash"
        )
      )
        throw Error();
      const result = await run(
        new URL(proxy),
        smoke === true ? null : { token, expires, model },
        AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]),
      );
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(result));
    } catch {
      res.writeHead(503).end();
    } finally {
      busy = false;
    }
  },
);
server.requestTimeout = 10000;
server.listen(0, "127.0.0.1", () => {
  const file = dir + "/family-ls.json";
  fs.writeFileSync(
    file + ".tmp",
    JSON.stringify({ port: server.address().port, auth, cert }),
    { mode: 0o600 },
  );
  fs.renameSync(file + ".tmp", file);
});
