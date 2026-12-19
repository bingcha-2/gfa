const http = require("node:http");
const { spawn, execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { once } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");
const { createRequire } = require("node:module");
const serverRequire = createRequire(
  require.resolve("../../apps/server/package.json"),
);
const { SocksClient } = createRequire(serverRequire.resolve("fetch-socks"))(
  "socks",
);

const root = process.env.HOME + "/Library/Application Support/GFA-LS";
const binary = root + "/language_server";
const join = Buffer.concat;
function uint(n) {
  const bytes = [];
  do {
    bytes.push((n & 127) | (n > 127 ? 128 : 0));
    n >>>= 7;
  } while (n);
  return Buffer.from(bytes);
}
function field(id, data) {
  const b = Buffer.from(data);
  return join([uint(id * 8 + 2), uint(b.length), b]);
}
function initialState(token, expires) {
  // Only the short-lived access token is exposed to the isolated LS.
  const info = join([
    field(1, token),
    field(2, "Bearer"),
    field(4, join([uint(8), uint(expires)])),
  ]);
  const row = field(1, info.toString("base64"));
  const entry = join([field(1, "oauthTokenInfoSentinelKey"), field(2, row)]);
  return field(1, field(1, entry));
}
function portFromMessage(data) {
  let i = 0;
  function read() {
    let v = 0;
    for (let shift = 0; shift < 35 && i < data.length; shift += 7) {
      const b = data[i++];
      v += (b & 127) * 2 ** shift;
      if (b < 128) return v;
    }
    throw Error("invalid callback");
  }
  while (i < data.length) {
    const tag = read();
    if ((tag & 7) === 0) {
      const v = read();
      if (tag === 40 && v > 0 && v < 65536) return v;
    } else if ((tag & 7) === 2) {
      const n = read();
      i += n;
    } else throw Error("invalid wire type");
  }
  throw Error("missing HTTP port");
}
async function listen(server, sockets) {
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => s.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
function extension(secret, account, started, stats) {
  return http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers["x-codeium-csrf-token"] !== secret)
      return res.writeHead(403).end();
    try {
      const chunks = [];
      let len = 0;
      for await (const b of req) {
        if ((len += b.length) > 65536) throw Error();
        chunks.push(b);
      }
      const data = join(chunks);
      const rpc = req.url.split("/").pop();
      res.setHeader(
        "Content-Type",
        req.headers["content-type"] || "application/proto",
      );
      if (rpc === "LanguageServerStarted")
        started.resolve(portFromMessage(data));
      if (rpc === "SubscribeToUnifiedStateSyncTopic") {
        const isAuth = data.subarray(5).equals(field(1, "uss-oauth"));
        if (isAuth) stats.auth = true;
        const msg =
          isAuth && account
            ? initialState(account.token, account.expires)
            : field(1, "");
        const frame = Buffer.alloc(5);
        frame.writeUInt32BE(msg.length, 1);
        res.write(join([frame, msg]));
        return;
      }
      res.end();
    } catch {
      res.writeHead(400).end();
    }
  });
}
function connectHttpProxy(proxy, target) {
  const transport = proxy.protocol === "https:" ? require("node:https") : http;
  const headers = { Host: target };
  if (proxy.username || proxy.password) {
    const auth = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
    headers["Proxy-Authorization"] = "Basic " + Buffer.from(auth).toString("base64");
  }
  return new Promise((resolve, reject) => {
    const request = transport.request({
      hostname: proxy.hostname.replace(/^\[|\]$/g, ""), port: proxy.port || undefined,
      method: "CONNECT", path: target, headers, agent: false,
    });
    const timer = setTimeout(() => request.destroy(Error("Proxy timeout")), 8000);
    request.once("error", (error) => { clearTimeout(timer); reject(error); });
    request.once("connect", (response, socket, head) => {
      clearTimeout(timer);
      if (response.statusCode !== 200) {
        socket.destroy();
        return reject(Error("Proxy refused CONNECT"));
      }
      if (head.length) socket.unshift(head);
      resolve({ socket });
    });
    request.end();
  });
}

function tunnel(proxy, sockets, stats) {
  if (!["socks5h:", "socks5:", "http:", "https:"].includes(proxy.protocol) || !proxy.hostname)
    throw Error("Unsupported proxy");
  const server = http.createServer((q, r) => r.writeHead(403).end());
  server.on("connect", async (req, c, head) => {
    const match = /^([a-z0-9.-]+\.googleapis\.com):443$/i.exec(req.url);
    if (!match) return c.destroy();
    try {
      const { socket } = proxy.protocol.startsWith("http")
        ? await connectHttpProxy(proxy, req.url)
        : await SocksClient.createConnection({
            proxy: {
              host: proxy.hostname,
              port: Number(proxy.port) || 1080,
              type: 5,
              userId: decodeURIComponent(proxy.username),
              password: decodeURIComponent(proxy.password),
            },
            command: "connect",
            destination: { host: match[1], port: 443 },
            timeout: 8000,
          });
      if (c.destroyed) return socket.destroy();
      stats.connected++;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => c.destroy());
      c.on("close", () => socket.destroy());
      c.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.write(head);
      c.pipe(socket);
      socket.pipe(c);
    } catch {
      stats.failed = true;
      c.destroy();
    }
  });
  return server;
}
async function run(proxy, account, signal) {
  const home = fs.mkdtempSync("/tmp/gfa-ls-");
  const stats = { auth: false, connected: 0, failed: false };
  const sockets = new Set();
  const started = Promise.withResolvers();
  const csrf = randomUUID(),
    secret = randomUUID();
  const ext = extension(secret, account, started, stats);
  let bridge, child;
  try {
    bridge = tunnel(proxy, sockets, stats);
    const port = await listen(ext, sockets),
      exit = await listen(bridge, sockets);
    const url = "http://127.0.0.1:" + exit;
    const version = execFileSync(
      "/usr/bin/plutil",
      ["-extract", "CFBundleShortVersionString", "raw", root + "/Info.plist"],
      { encoding: "utf8" },
    ).trim();
    const policy =
      '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))' +
      [port, exit]
        .map(
          (n) => '(allow network-outbound (remote ip "localhost:' + n + '"))',
        )
        .join("");
    child = spawn(
      "/usr/bin/sandbox-exec",
      [
        "-p",
        policy,
        binary,
        "--enable_lsp",
        "--csrf_token",
        csrf,
        "--extension_server_port",
        String(port),
        "--extension_server_csrf_token",
        secret,
        "--cloud_code_endpoint",
        "https://daily-cloudcode-pa.googleapis.com",
        "--app_data_dir",
        "gfa-check",
      ],
      {
        cwd: home,
        env: {
          HOME: home,
          TMPDIR: home,
          PATH: "/usr/bin:/bin",
          HTTP_PROXY: url,
          HTTPS_PROXY: url,
          http_proxy: url,
          https_proxy: url,
          NO_PROXY: "localhost,127.0.0.1,::1",
        },
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.stdin.end(
      join([
        field(1, "Antigravity"),
        field(7, version),
        field(12, "antigravity"),
        field(4, "en-US"),
      ]),
    );
    const ended = once(child, "exit").then(() => {
      throw Error("LS exited");
    });
    ended.catch(() => {});
    const abort = new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(Error("timeout")), {
        once: true,
      }),
    );
    const ls = await Promise.race([started.promise, ended, abort]);
    const call = async (method, body) => {
      const response = await fetch(
        "http://127.0.0.1:" +
          ls +
          "/exa.language_server_pb.LanguageServerService/" +
          method,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-codeium-csrf-token": csrf,
          },
          body: JSON.stringify(body),
          signal,
          redirect: "error",
        },
      );
      const data = await response.json();
      if (!response.ok) {
        const err = Error("LS RPC failure");
        err.status = classify(data);
        throw err;
      }
      return data;
    };
    if (!account) {
      const session = await call("StartCascade", {
        source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      });
      if (!session.cascadeId) throw Error("no session");
      await call("DeleteCascadeTrajectory", { cascadeId: session.cascadeId });
      stats.session = true;
      await new Promise((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: exit,
          method: "CONNECT",
          path: "daily-cloudcode-pa.googleapis.com:443",
          signal,
        });
        req.on("connect", (res, s) => {
          s.destroy();
          if (res.statusCode === 200) resolve();
          else reject(Error("proxy refused"));
        });
        req.on("error", reject);
        req.end();
      });
      return stats;
    }
    try {
      return await Promise.race([
        check(call, account, stats, signal),
        ended,
        abort,
      ]);
    } catch (e) {
      if (stats.failed) return "PROXY";
      if (e.status && e.status !== "ERROR") return e.status;
      throw e;
    }
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill("SIGKILL");
      await stopped;
    }
    ext.close();
    bridge?.close();
    for (const s of sockets) s.destroy();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
module.exports = { run, connectHttpProxy };

function classify(value) {
  const text = JSON.stringify(value);
  if (
    /TOS_VIOLATION|service has been disabled in this account for violation of terms/i.test(
      text,
    )
  )
    return "DISABLED";
  if (/RESTRICTED_AGE/i.test(text)) return "RESTRICTED";
  if (/VALIDATION_REQUIRED|verify your account/i.test(text)) return "VERIFY";
  if (/RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|\b429\b/.test(text)) return "QUOTA";
  return "ERROR";
}
function trajectory(result) {
  const steps = result?.trajectory?.steps;
  if (!Array.isArray(steps)) return;
  for (const step of [...steps].reverse()) {
    const value = step.step?.value;
    const error =
      step.errorMessage ?? (step.step?.case === "errorMessage" && value);
    if (error) return classify(error);
    const reply =
      step.plannerResponse ?? (step.step?.case === "plannerResponse" && value);
    if (!reply) continue;
    const parts = reply.response?.candidates?.[0]?.content?.parts;
    const text =
      reply.modifiedResponse ||
      reply.response?.text ||
      (typeof reply.response === "string"
        ? reply.response
        : parts?.find((p) => !p.thought && p.text)?.text);
    if (typeof text === "string" && text.trim()) return "OK";
  }
}
async function check(call, account, stats, signal) {
  for (let i = 0; i < 50 && !stats.auth; i++)
    await sleep(100, undefined, { signal });
  if (!stats.auth) throw Error("No auth subscription");
  // Let the language server initialize its own model catalog before sending.
  for (let i = 0; i < 80 && !stats.connected && !stats.failed; i++)
    await sleep(100, undefined, { signal });
  if (stats.failed || !stats.connected) return "PROXY";
  await sleep(1200, undefined, { signal });
  // Use the signed-in Language Server's own catalog for this session.
  const directory = await call("GetAvailableModels", {});
  const entry = directory.response?.models?.[account.model];
  if (!entry?.model || entry.disabled) return "ERROR";
  const { cascadeId } = await call("StartCascade", {
    source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
  });
  if (!cascadeId) throw Error("No session");
  const session = { cascadeId };
  try {
    await call("SendUserCascadeMessage", {
      cascadeId,
      items: [{ text: "Reply only OK. Do not use tools." }],
      cascadeConfig: {
        plannerConfig: {
          requestedModel: { model: entry.model },
          maxOutputTokens: 8,
        },
        checkpointConfig: { maxOutputTokens: 8 },
      },
    });
    while (!signal.aborted) {
      const result = trajectory(await call("GetCascadeTrajectory", session));
      if (result) return stats.connected ? result : "PROXY";
      if (stats.failed) return "PROXY";
      await sleep(500, undefined, { signal });
    }
    throw Error("timeout");
  } finally {
    await call("DeleteCascadeTrajectory", session).catch(() => {});
  }
}
module.exports.trajectory = trajectory;
