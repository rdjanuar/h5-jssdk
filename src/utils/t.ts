import { signal } from "@lit-labs/signals";
import { getStorage } from ".";
import { getDictionary } from "./dictionary";
import { parseIncomingParams } from "./parse";

const INIT_LANG_TIMEOUT_MS = 1000;

function normalizeLang(lang: unknown): string {
  if (typeof lang !== "string") return "id_ID";

  const normalized = lang.trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "en" || normalized.startsWith("en_")) return "en_US";
  if (
    normalized === "id" ||
    normalized === "in" ||
    normalized.startsWith("id_") ||
    normalized.startsWith("in_")
  ) {
    return "id_ID";
  }

  return "id_ID";
}

export const storedLang = signal("id");
let initPromise: Promise<string> | null = null;
let hasResolvedLang = false;

function extractLangString(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? trimmed : null;
  }

  if (val !== null && typeof val === "object") {
    const record = val as Record<string, unknown>;
    for (const field of ["lang", "language", "value", "data"]) {
      const candidate = record[field];
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }

  return null;
}

function updateStoredLang(val: unknown): string {
  const extracted = extractLangString(val);
  if (extracted) {
    hasResolvedLang = true;
    storedLang.set(extracted);
  }
  return storedLang.get();
}

export function initLang(): Promise<string> {
  if (hasResolvedLang) {
    return Promise.resolve(storedLang.get());
  }

  if (!initPromise) {
    const currentPromise = getStorage<unknown>("lang", INIT_LANG_TIMEOUT_MS, (lateVal) => {
      updateStoredLang(lateVal);
    })
      .then((val) => {
        const result = updateStoredLang(val);
        if (!hasResolvedLang && initPromise === currentPromise) {
          initPromise = null;
        }
        return result;
      })
      .catch(() => {
        if (!hasResolvedLang && initPromise === currentPromise) {
          initPromise = null;
        }
        return storedLang.get();
      });

    initPromise = currentPromise;
  }

  return initPromise;
}

export function getLang(forceLang?: string): string {
  const root = parseIncomingParams(window.location.search);
  const lang = forceLang || root.get("lang") || storedLang.get();

  return normalizeLang(lang);
}

function formatCase(text: string, mode?: string): string {
  if (!mode || mode === "normal") return text;

  if (mode === "lower") return text.toLocaleLowerCase();
  if (mode === "upper") return text.toLocaleUpperCase();

  return text;
}

const INTERPOLATE_REGEX = /{%\s*(\w+)\s*%}|\{\s*(\w+)\s*\}|%\s*(\w+)\s*%/g;

function interpolate(text: string, params: Record<string, any> = {}): string {
  return text.replace(INTERPOLATE_REGEX, (match: string, a?: string, b?: string, c?: string) => {
    const key = a || b || c;

    if (!key || !(key in params)) {
      return match;
    }

    return String(params[key]);
  });
}

interface TOptions {
  lang?: string;
  params?: Record<string, any>;
  case?: "lower" | "upper" | "capitalize" | "normal";
}

function parseOptions(options?: string | TOptions): TOptions {
  if (typeof options === "string") return { lang: options };
  return options || {};
}

function resolve(dict: Record<string, string> | undefined, key: string, opts: TOptions): string {
  const { params, case: caseMode } = opts;
  const value = dict?.[key];

  if (value) {
    return formatCase(interpolate(value, params), caseMode);
  }

  return formatCase(key, caseMode);
}

export function t(key: string, options?: string | TOptions): string {
  const opts = parseOptions(options);
  const lang = getLang(opts.lang);
  const dict = getDictionary(lang);

  return resolve(dict, key, opts);
}
