export class AppError extends Error {
  /** Operator-facing reason. Shown in Discord alerts, not in the client response. */
  detail?: string;

  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly errors?: import("../errors").ApiFieldError[]
  ) {
    super(message);
    this.name = "AppError";
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

export const toNumber = (value: unknown, fallback = 0): number => {
  if (typeof value === "number" && !Number.isNaN(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
};

export const stripJsonCodeFences = (text: string): string =>
  text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

export const extractFirstJsonSlice = (text: string): string | null => {
  const cleaned = stripJsonCodeFences(text);
  const startObj = cleaned.indexOf("{");
  const startArr = cleaned.indexOf("[");

  let start = -1;
  if (startObj === -1 && startArr === -1) return null;
  if (startObj === -1) start = startArr;
  else if (startArr === -1) start = startObj;
  else start = Math.min(startObj, startArr);

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];

    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{" || ch === "[") {
      depth += 1;
      continue;
    }

    if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return cleaned.slice(start, i + 1);
      }
    }
  }

  return null;
};

/**
 * Models sometimes close a string with the next key's quote (`...app "subtopics":`)
 * or omit the comma between fields. Repair those before giving up and calling another model.
 */
function repairModelJson(raw: string): string {
  let out = "";
  let inString = false;
  let escape = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escape) {
        out += ch;
        escape = false;
        continue;
      }
      if (ch === "\\") {
        const next = raw[i + 1];
        if (!next || !"\"\\/bfnrtu".includes(next)) continue;
        out += ch;
        escape = true;
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      if (ch < " ") continue;
      if (ch === '"') {
        if (/^"[A-Za-z_][\w]*"\s*:/.test(raw.slice(i))) {
          out += '", ';
          out += ch;
          inString = true;
          continue;
        }
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch < " " && ch !== "\n" && ch !== "\r" && ch !== "\t") {
      continue;
    }
    out += ch;
  }

  if (escape && out.endsWith("\\")) out = out.slice(0, -1);
  if (inString) out += '"';

  out = out.replace(/([}\]"0-9])(\s+)(?="[A-Za-z_][\w]*"\s*:)/g, "$1,$2");
  out = out.replace(/,?\s*"[^"\\]*"\s*:\s*$/, "");
  out = out.replace(/,\s*([}\]])/g, "$1");
  out = out.replace(/,\s*$/, "");
  const stack: string[] = [];
  let scanString = false;
  let scanEscape = false;
  for (const ch of out) {
    if (scanString) {
      if (scanEscape) {
        scanEscape = false;
        continue;
      }
      if (ch === "\\") {
        scanEscape = true;
        continue;
      }
      if (ch === '"') scanString = false;
      continue;
    }
    if (ch === '"') {
      scanString = true;
      continue;
    }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if ((ch === "}" || ch === "]") && stack.length > 0) stack.pop();
  }
  while (stack.length > 0) {
    const open = stack.pop();
    out += open === "{" ? "}" : "]";
  }
  return out;
}

export const parseModelJson = <T>(text: string): T => {
  const raw = (text ?? "").trim();
  if (!raw) {
    throw new AppError(502, "AI returned an empty response. Please try again.");
  }

  const attempts: string[] = [raw, stripJsonCodeFences(raw)];
  const sliced = extractFirstJsonSlice(raw);
  if (sliced && !attempts.includes(sliced)) {
    attempts.push(sliced);
  }
  const cleaned = stripJsonCodeFences(raw);
  const startObj = cleaned.indexOf("{");
  const startArr = cleaned.indexOf("[");
  const start =
    startObj === -1 ? startArr : startArr === -1 ? startObj : Math.min(startObj, startArr);
  if (start >= 0) {
    const tail = cleaned.slice(start);
    if (!attempts.includes(tail)) attempts.push(tail);
  }
  for (const candidate of [...attempts]) {
    const repaired = repairModelJson(candidate);
    if (repaired !== candidate && !attempts.includes(repaired)) {
      attempts.push(repaired);
    }
  }

  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // try next candidate
    }
  }

  console.error(
    `[AI Response] Gemini returned text that is not valid JSON.\n` +
      `  Raw response preview: ${stripJsonCodeFences(raw).slice(0, 400)}${raw.length > 400 ? "..." : ""}`
  );

  throw new AppError(
    502,
    "AI returned a response we could not read. Please try again."
  );
};

export const safeJsonParse = <T>(text: string): T => parseModelJson<T>(text);
