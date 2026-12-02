const BRIDGE_POLL_INTERVAL_MS = 50;
const BRIDGE_MAX_WAIT_MS = 10_000;
const STORAGE_RETRY_DELAY_MS = 150;
const STORAGE_MAX_RETRIES = 3;

type MiniAppWindow = Window & {
  WeixinJSBridge?: unknown;
  QQJSBridge?: unknown;
  __wxjs_environment?: string;
};

export function getAppId(): string | null {
  if (typeof window === "undefined") return null;
  const match = window.navigator.userAgent.match(/TMA\/(\S+)/);
  return match ? match[1] : null;
}

function getSdk() {
  if (typeof window === "undefined") return undefined;
  if (typeof window.wx?.getStorage === "function") return window.wx;
  if (typeof window.tcsas?.getStorage === "function") return window.tcsas;
  return window.wx || window.tcsas;
}

function hasNativeBridge(): boolean {
  if (typeof window === "undefined") return false;
  const win = window as MiniAppWindow;
  return Boolean(win.WeixinJSBridge || win.QQJSBridge);
}

export function isInMiniAppContainer(): boolean {
  if (typeof window === "undefined") return false;
  const win = window as MiniAppWindow;
  return (
    Boolean(getAppId()) ||
    Boolean(win.WeixinJSBridge) ||
    Boolean(win.QQJSBridge) ||
    win.__wxjs_environment === "miniprogram" ||
    Boolean(window.wx?.miniProgram || window.tcsas?.miniProgram)
  );
}

function isBridgeAndSdkReady(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof getSdk()?.getStorage === "function" &&
    isInMiniAppContainer()
  );
}

function waitForCondition(
  predicate: () => boolean,
  onReady: () => void,
  onTimeout: () => void,
  maxWaitMs: number,
): () => void {
  if (predicate()) {
    onReady();
    return () => {};
  }

  if (maxWaitMs <= 0) {
    onTimeout();
    return () => {};
  }

  let finished = false;

  const cleanup = () => {
    document.removeEventListener("WeixinJSBridgeReady", check);
    document.removeEventListener("QQJSBridgeReady", check);
    clearInterval(pollTimer);
    clearTimeout(maxTimer);
  };

  const check = () => {
    if (finished || !predicate()) return;
    finished = true;
    cleanup();
    onReady();
  };

  const pollTimer = setInterval(check, BRIDGE_POLL_INTERVAL_MS);
  const maxTimer = setTimeout(() => {
    if (finished) return;
    finished = true;
    cleanup();
    onTimeout();
  }, maxWaitMs);

  document.addEventListener("WeixinJSBridgeReady", check);
  document.addEventListener("QQJSBridgeReady", check);

  return () => {
    if (finished) return;
    finished = true;
    cleanup();
  };
}

function onBridgeAndSdkReady(
  callback: () => void,
  onTimeout: () => void,
  maxWaitMs = BRIDGE_MAX_WAIT_MS,
): () => void {
  return waitForCondition(isBridgeAndSdkReady, callback, onTimeout, maxWaitMs);
}

function parseJsonSafely(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function unwrapStorageResult<V>(res: unknown): V | null {
  const parsedRes = parseJsonSafely(res);

  let raw: unknown;
  if (parsedRes !== null && typeof parsedRes === "object") {
    if ("data" in parsedRes) {
      raw = (parsedRes as { data?: unknown }).data;
    } else if ("errMsg" in parsedRes) {
      return null;
    } else {
      raw = parsedRes;
    }
  } else {
    raw = parsedRes;
  }

  const parsed = parseJsonSafely(raw);

  if (
    parsed !== null &&
    typeof parsed === "object" &&
    "data" in parsed &&
    Object.keys(parsed).length === 1
  ) {
    return (parseJsonSafely((parsed as { data?: unknown }).data) ?? null) as V | null;
  }

  return (parsed ?? null) as V | null;
}

export function getStorage<V>(
  key: string,
  timeoutMs = 300,
  onLateValue?: (value: V) => void,
): Promise<V | null> {
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const deadline = Date.now() + BRIDGE_MAX_WAIT_MS;
    let settled = false;
    let finished = false;
    let attemptId = 0;
    let bridgeRetries = 0;
    let waitingForNativeBridge = false;
    let cancelBridgeWait: (() => void) | null = null;
    let cancelNativeBridgeWait: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupAsync = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      cancelBridgeWait?.();
      cancelBridgeWait = null;
      cancelNativeBridgeWait?.();
      cancelNativeBridgeWait = null;
    };

    const settle = (value: V | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(uiTimer);
      resolve(value);
    };

    const finish = (value: V | null) => {
      if (finished) return;
      finished = true;
      cleanupAsync();
      settle(value);
    };

    const remainingWaitMs = () => Math.max(0, deadline - Date.now());

    const shouldKeepTrying = () => !finished && (!settled || Boolean(onLateValue));

    const scheduleWaitForNativeBridge = () => {
      if (waitingForNativeBridge || !shouldKeepTrying()) return;
      const remaining = remainingWaitMs();
      if (remaining <= 0) {
        finish(null);
        return;
      }
      waitingForNativeBridge = true;
      cancelNativeBridgeWait = waitForCondition(
        hasNativeBridge,
        () => {
          waitingForNativeBridge = false;
          cancelNativeBridgeWait = null;
          if (!shouldKeepTrying()) return;
          attemptGetStorage();
        },
        () => {
          waitingForNativeBridge = false;
          cancelNativeBridgeWait = null;
          if (!finished) {
            console.warn("[getStorage] native bridge not ready within max wait:", {
              key,
              hasBridge: hasNativeBridge(),
              hasSdk: typeof getSdk()?.getStorage === "function",
            });
            finish(null);
          }
        },
        remaining,
      );
    };

    const scheduleRetry = (err: unknown, reason: "failed" | "threw") => {
      if (!shouldKeepTrying()) return;

      if (!hasNativeBridge()) {
        scheduleWaitForNativeBridge();
        return;
      }

      if (bridgeRetries < STORAGE_MAX_RETRIES && remainingWaitMs() > STORAGE_RETRY_DELAY_MS) {
        bridgeRetries += 1;
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
        }
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (!shouldKeepTrying()) return;
          attemptGetStorage();
        }, STORAGE_RETRY_DELAY_MS);
        return;
      }

      console.warn(`[getStorage] ${reason}:`, key, err);
      finish(null);
    };

    const attemptGetStorage = () => {
      if (!shouldKeepTrying()) return;

      const sdk = getSdk();
      if (typeof sdk?.getStorage !== "function") {
        scheduleRetry(new Error("SDK getStorage is unavailable"), "failed");
        return;
      }

      const currentAttempt = ++attemptId;
      const calledWithoutNativeBridge = !hasNativeBridge();
      if (calledWithoutNativeBridge) {
        scheduleWaitForNativeBridge();
      }

      try {
        sdk.getStorage({
          key,
          success: (res: unknown) => {
            if (finished) return;
            const parsed = unwrapStorageResult<V>(res);
            const isEmpty = parsed === null || parsed === "";

            if (isEmpty) {
              if (currentAttempt !== attemptId) return;
              if (calledWithoutNativeBridge && !hasNativeBridge()) return;
            }

            if (settled) {
              if (parsed !== null) {
                finished = true;
                cleanupAsync();
                onLateValue?.(parsed);
              } else {
                finish(null);
              }
            } else {
              finish(parsed);
            }
          },
          fail: (err: unknown) => {
            if (currentAttempt !== attemptId) return;
            scheduleRetry(err, "failed");
          },
        });
      } catch (err) {
        if (currentAttempt !== attemptId) return;
        scheduleRetry(err, "threw");
      }
    };

    const uiTimer = setTimeout(() => {
      if (!onLateValue) {
        finish(null);
      } else {
        settle(null);
      }
    }, timeoutMs);

    cancelBridgeWait = onBridgeAndSdkReady(
      () => {
        attemptGetStorage();
      },
      () => {
        console.warn("[getStorage] bridge/SDK not ready within max wait:", {
          key,
          hasBridge: hasNativeBridge(),
          hasSdk: typeof getSdk()?.getStorage === "function",
        });
        finish(null);
      },
      BRIDGE_MAX_WAIT_MS,
    );
  });
}

export * from "./validation";
export * from "./redirect";
export * from "./url";
export * from "./dictionary";
export * from "./payment-method";
export * from "./tracking";
