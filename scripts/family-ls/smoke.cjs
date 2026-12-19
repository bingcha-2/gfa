// Run inside the GFA server container. No account, OAuth token or message.
const { randomBytes } = require("node:crypto");
const { auth, cert, port } = JSON.parse(
  require("fs").readFileSync("/data/family-ls.json", "utf8"),
);
const rawProxy = process.env.GFA_PROXY_URL?.trim() || process.env.GLOBAL_PROXY_URL;
if (!rawProxy) throw Error("Proxy required");
const proxy = rawProxy.replace(/\{session\}|%7Bsession%7D/gi, () => randomBytes(6).toString("hex"));
const req = require("https").request(
  {
    hostname: "host.docker.internal",
    port,
    servername: "localhost",
    ca: cert,
    agent: false,
    method: "POST",
    path: "/check",
    headers: { Authorization: "Bearer " + auth },
    signal: AbortSignal.timeout(40000),
  },
  (res) => {
    console.log("Status", res.statusCode);
    if (res.statusCode !== 200) process.exitCode = 1;
    res.pipe(process.stdout);
  },
);
req.end(JSON.stringify({ proxy, smoke: true }));
