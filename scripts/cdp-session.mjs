// 极简 CDP 客户端：本机 playwright-core 副本的 selector 引擎不可用（Node 26 实测 locator 恒为 0），
// 浏览器验收改走原生 CDP（Node 内置 WebSocket / fetch），无额外依赖。
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await readFile(path, "utf8");
    } catch {
      if (Date.now() > deadline)
        throw new Error("Chrome 未在超时内暴露 DevTools 端口");
      await sleep(100);
    }
  }
}

export async function launchChrome({
  executablePath = process.env.CHROMIUM_PATH,
  width = 1440,
  height = 900,
} = {}) {
  // Chrome 的 Unix 单例套接字有 ~108 字符路径上限；宿主把 TMPDIR 指到很深的工具目录时
  // （如 <repo>/.openclaw/tmp）Chrome 会 FATAL 退出。统一用 /tmp 这类短路径，
  // 并通过 --no-proxy-server 让 127.0.0.1 固定装置绕过环境里的出站代理。
  const shortTmp =
    process.env.CDP_TMPDIR ?? (existsSync("/tmp") ? "/tmp" : tmpdir());
  const profile = await mkdtemp(join(shortTmp, "cdp-profile-"));
  // Chrome（Chromium 157）在 Linux 上仍从环境变量读代理设置，--no-proxy-server 不足以覆盖；
  // 清掉代理变量，确保 127.0.0.1 固定装置不会被宿主的出站代理拦走。
  const env = {
    ...process.env,
    TMPDIR: shortTmp,
    TMP: shortTmp,
    TEMP: shortTmp,
  };
  for (const key of [
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
  ])
    delete env[key];
  const child = spawn(
    executablePath ?? "chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--hide-scrollbars",
      // 关闭后台联网/组件更新与 Chrome 157 的 Cobrowsing 外呼：这些后台请求会让
      // 某些隔离宿主里 Page.navigate 迟迟不返回，固定装置本身不需要它们。
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-breakpad",
      "--disable-client-side-phishing-detection",
      "--disable-component-extensions-with-background-pages",
      "--disable-default-apps",
      "--disable-dev-shm-usage",
      "--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion,Cobrowsing",
      "--disable-hang-monitor",
      "--disable-ipc-flooding-protection",
      "--disable-popup-blocking",
      "--disable-prompt-on-repost",
      "--disable-renderer-backgrounding",
      "--disable-sync",
      "--enable-automation",
      "--metrics-recording-only",
      "--no-pings",
      "--password-store=basic",
      "--use-mock-keychain",
      "--remote-debugging-port=0",
      "--remote-allow-origins=*",
      "--no-proxy-server",
      `--window-size=${width},${height}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], env },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const ports = await waitForFile(join(profile, "DevToolsActivePort"), 20000);
  const port = Number(ports.split("\n")[0]);
  const browserWs = `ws://127.0.0.1:${port}${ports.split("\n")[1].trim()}`;
  return {
    port,
    browserWs,
    async close() {
      // 先挂 exit 监听再发信号：Chrome 可能在 kill 与 once('exit') 之间就退出，
      // 错过事件会让整个测试进程永远停在 teardown。
      const exited = child.exitCode !== null || child.signalCode !== null;
      if (!exited) {
        const done = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await Promise.race([done, sleep(3000)]);
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        await Promise.race([done, sleep(1000)]);
      }
      // Chrome 的 crashpad 子进程可能继承 stderr 管道；不主动销毁会让 Node 事件循环
      // 一直等这条永远不关的管道，测试在打印完结果后挂住。
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      await rm(profile, { recursive: true, force: true }).catch(() => {});
      if (stderr.includes("FATAL")) console.error(stderr.slice(0, 500));
    },
  };
}

export async function openPage(port) {
  const targets = await (
    await fetch(`http://127.0.0.1:${port}/json/list`)
  ).json();
  const target = targets.find((item) => item.type === "page");
  // Node 内置 WebSocket(undici) 与 Chrome 157 握手失败；用 ws（可用 WS_MODULE 指定绝对路径）。
  let WS;
  try {
    ({ default: WS } = await import(process.env.WS_MODULE ?? "ws"));
  } catch {
    throw new Error(
      "缺少 ws 模块：设置 WS_MODULE 指向可用的 ws 包（本仓库不内置浏览器依赖）",
    );
  }
  const ws = new WS(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", (error) =>
      reject(new Error("CDP 连接失败: " + error.message)),
    );
  });

  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error)
        reject(new Error(`${message.error.message} (${message.error.code})`));
      else resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message);
  });

  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      );
    });

  const on = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        "页面脚本异常: " +
          (result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text),
      );
    return result.result.value;
  };

  const waitFor = async (
    expression,
    { timeout = 60000, label = expression } = {},
  ) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      if (await evaluate(expression)) return;
      if (Date.now() > deadline) throw new Error("等待超时: " + label);
      await sleep(150);
    }
  };

  const navigate = async (url, { timeout = 60000 } = {}) => {
    const loaded = new Promise((resolve) => {
      const off = on((message) => {
        if (message.method === "Page.loadEventFired") {
          off();
          resolve();
        }
      });
    });
    await send("Page.navigate", { url });
    await Promise.race([
      loaded,
      sleep(timeout).then(() => {
        throw new Error("页面加载超时: " + url);
      }),
    ]);
  };

  const screenshot = async (path) => {
    const { writeFile } = await import("node:fs/promises");
    const original = await send("Page.getLayoutMetrics");
    const size = original.cssContentSize ?? original.contentSize;
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: Math.max(600, Math.ceil(size.height)),
      deviceScaleFactor: 1,
      mobile: false,
    });
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
    });
    await send("Emulation.clearDeviceMetricsOverride");
    await writeFile(path, Buffer.from(shot.data, "base64"));
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  // 测试收尾：terminate 立即释放套接字，避免对端已退出时 close 握手把事件循环拖住。
  return {
    send,
    on,
    evaluate,
    waitFor,
    navigate,
    screenshot,
    close: () => {
      try {
        ws.terminate();
      } catch {}
    },
  };
}
