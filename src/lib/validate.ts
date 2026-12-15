import type {
  BillAnalysis,
  BillParse,
  DischargeParse,
  DocType,
} from "@/lib/types";

export const MAX_JSON_BODY_BYTES = 200 * 1024;
// A typed turn adds the user message plus the model's output items (reasoning,
// message, function calls and their outputs), so allow a long conversation;
// MAX_JSON_BODY_BYTES is the real cost bound.
const MAX_CHAT_ITEMS = 150;
const MAX_CHAT_TEXT = 4_000;
const MAX_HISTORY_STRING = 32_000;
const MAX_LIST_ITEMS = 50;
const MAX_ANALYSIS_LINES = 100;

export class InputValidationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
    this.name = "InputValidationError";
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Read the raw request body, stopping as soon as it passes maxBytes. A
// declared Content-Length over the cap is rejected before reading; a chunked
// body with no Content-Length is counted as it streams, so neither can make
// the server buffer more than maxBytes.
export async function readBodyBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared) {
    const bytes = Number(declared);
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new InputValidationError("Invalid Content-Length");
    }
    if (bytes > maxBytes) throw new InputValidationError("Request is too large", 413);
  }
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new InputValidationError("Request is too large", 413);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readJsonBody(
  req: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const text = new TextDecoder().decode(await readBodyBytes(req, maxBytes));

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InputValidationError("Invalid JSON body");
  }
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validContent(value: unknown): boolean {
  if (typeof value === "string") return value.length <= MAX_CHAT_TEXT;
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return false;
  return value.every(
    (part) =>
      isPlainObject(part) &&
      (part.type === "input_text" || part.type === "output_text") &&
      boundedString(part.text, MAX_CHAT_TEXT),
  );
}

function stringsAreBounded(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return value.length <= MAX_HISTORY_STRING;
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return true;
  }
  if (depth >= 6) return false;
  if (Array.isArray(value)) {
    return value.length <= 100 && value.every((item) => stringsAreBounded(item, depth + 1));
  }
  if (isPlainObject(value)) {
    return (
      Object.keys(value).length <= 50 &&
      Object.values(value).every((item) => stringsAreBounded(item, depth + 1))
    );
  }
  return false;
}

function validChatItem(item: unknown): boolean {
  if (!isPlainObject(item) || !stringsAreBounded(item)) return false;

  const type = item.type;
  const role = item.role;
  if (role !== undefined && role !== "user" && role !== "assistant") return false;

  if (type === undefined) {
    return (role === "user" || role === "assistant") && validContent(item.content);
  }
  if (
    type !== "message" &&
    type !== "function_call" &&
    type !== "function_call_output" &&
    type !== "reasoning"
  ) {
    return false;
  }

  if (type === "message") {
    return (role === "user" || role === "assistant") && validContent(item.content);
  }
  if (type === "function_call") {
    return (
      boundedString(item.call_id, 200) &&
      boundedString(item.name, 200) &&
      boundedString(item.arguments, MAX_HISTORY_STRING)
    );
  }
  if (type === "function_call_output") {
    return boundedString(item.call_id, 200) && boundedString(item.output, MAX_HISTORY_STRING);
  }

  // Reasoning items are provider-owned and may gain fields over time. Preserve
  // them verbatim while bounding their nesting, collection sizes and strings.
  return stringsAreBounded(item);
}

export type ValidChatBody = {
  docType: DocType;
  parse: BillParse | DischargeParse;
  analysis?: BillAnalysis;
  input: unknown[];
};

export function validateChatBody(value: unknown): ValidChatBody {
  if (!isPlainObject(value)) throw new InputValidationError("Invalid chat request");
  if (value.docType !== "bill" && value.docType !== "discharge") {
    throw new InputValidationError("Invalid document type");
  }
  // buildVoiceSession reads the bill's analysis or the discharge fields
  // directly, so check the shape it needs for this docType.
  if (value.docType === "bill") {
    if (!validBillParse(value.parse)) throw new InputValidationError("Invalid parse data");
    if (!validAnalysis(value.analysis)) {
      throw new InputValidationError("Invalid analysis data");
    }
  } else {
    if (!validDischargeParse(value.parse)) {
      throw new InputValidationError("Invalid parse data");
    }
    if (value.analysis !== undefined && !isPlainObject(value.analysis)) {
      throw new InputValidationError("Invalid analysis data");
    }
  }
  if (
    !Array.isArray(value.input) ||
    value.input.length === 0 ||
    value.input.length > MAX_CHAT_ITEMS ||
    !value.input.every(validChatItem)
  ) {
    throw new InputValidationError("Invalid chat history");
  }

  return value as ValidChatBody;
}

function validAnalyzedLine(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    Number.isInteger(value.id) &&
    (value.id as number) >= 0 &&
    boundedString(value.description, 500) &&
    boundedString(value.cpt, 50) &&
    finiteNumber(value.billed) &&
    (value.fair_high === null || finiteNumber(value.fair_high)) &&
    typeof value.flagged === "boolean" &&
    typeof value.duplicate === "boolean" &&
    finiteNumber(value.overcharge)
  );
}

function validAnalysis(value: unknown): value is BillAnalysis {
  return (
    isPlainObject(value) &&
    Array.isArray(value.lines) &&
    value.lines.length <= MAX_ANALYSIS_LINES &&
    value.lines.every(validAnalyzedLine) &&
    finiteNumber(value.total_billed) &&
    finiteNumber(value.total_overcharge)
  );
}

function validBillParse(value: unknown): value is BillParse {
  return (
    isPlainObject(value) &&
    (value.patient_name === undefined ||
      value.patient_name === null ||
      boundedString(value.patient_name, 200)) &&
    (value.service_date === undefined ||
      value.service_date === null ||
      boundedString(value.service_date, 200)) &&
    Array.isArray(value.line_items) &&
    value.line_items.length <= MAX_ANALYSIS_LINES &&
    value.line_items.every(
      (li) =>
        isPlainObject(li) &&
        boundedString(li.description, 500) &&
        boundedString(li.cpt, 50) &&
        (li.billed === null || finiteNumber(li.billed)),
    )
  );
}

export type ValidAppealBody = {
  analysis: BillAnalysis;
  service_date?: string;
  disputedIds: number[];
  patient_name?: string;
};

export function validateAppealBody(value: unknown): ValidAppealBody {
  if (!isPlainObject(value) || !validAnalysis(value.analysis)) {
    throw new InputValidationError("Invalid appeal request");
  }
  if (
    !Array.isArray(value.disputedIds) ||
    value.disputedIds.length > MAX_ANALYSIS_LINES ||
    !value.disputedIds.every((id) => Number.isInteger(id) && id >= 0)
  ) {
    throw new InputValidationError("Invalid disputed line IDs");
  }
  if (value.service_date !== undefined && !boundedString(value.service_date, 200)) {
    throw new InputValidationError("Invalid service date");
  }
  if (value.patient_name !== undefined && !boundedString(value.patient_name, 200)) {
    throw new InputValidationError("Invalid patient name");
  }
  return value as ValidAppealBody;
}

function validStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_LIST_ITEMS &&
    value.every((item) => boundedString(item, 500))
  );
}

function validMedication(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    boundedString(value.name, 200) &&
    // parse.ts passes the model's number through Number(), so a missing value
    // arrives as null (NaN serialized) and a dose can be fractional.
    (value.frequency_per_day === null ||
      (finiteNumber(value.frequency_per_day) &&
        value.frequency_per_day >= 0 &&
        value.frequency_per_day <= 100)) &&
    boundedString(value.duration, 200)
  );
}

function validDischargeParse(value: unknown): value is DischargeParse {
  return (
    isPlainObject(value) &&
    boundedString(value.diagnosis, 1_000) &&
    Array.isArray(value.medications) &&
    value.medications.length <= MAX_LIST_ITEMS &&
    value.medications.every(validMedication) &&
    validStringList(value.follow_ups) &&
    validStringList(value.warning_signs) &&
    validStringList(value.activity_restrictions)
  );
}

export function validateSummaryBody(value: unknown): { parse: DischargeParse } {
  if (!isPlainObject(value) || !validDischargeParse(value.parse)) {
    throw new InputValidationError("Invalid summary request");
  }
  return { parse: value.parse };
}
