import { AppError } from "@/lib/api";
import type { ImportRow } from "@/lib/inventory";

export type Cell = string | number;

/** A text value starting = + - @ would run as a formula when opened in a spreadsheet. */
const safe = (v: Cell) => (typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function downloadCsv(name: string, table: Cell[][]) {
  const cell = (v: Cell) => `"${String(safe(v)).replace(/"/g, '""')}"`;
  // The byte-order mark makes Excel read accented characters correctly.
  save(new Blob(["\ufeff" + table.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" }), `${name}.csv`);
}

export async function downloadExcel(name: string, table: Cell[][]) {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");
  const data = table.map((row, i) =>
    row.map((v) => {
      const bold = i === 0 ? { fontWeight: "bold" as const } : {};
      return typeof v === "number" ? { value: v, type: Number, ...bold } : { value: String(safe(v)), type: String, ...bold };
    }),
  );
  await writeXlsxFile(data).toFile(`${name}.xlsx`);
}

/** CSV with quoted fields; accepts comma, semicolon or tab separators. */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\ufeff/, "");
  const head = text.slice(0, text.search(/\r|\n/) === -1 ? text.length : text.search(/\r|\n/));
  const separator = [",", ";", "\t"].sort((a, b) => head.split(b).length - head.split(a).length)[0];
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === separator) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      out.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) out.push([...row, field]);
  return out;
}

export async function readTable(file: File): Promise<string[][]> {
  if (file.size > 5 * 1024 * 1024) throw new AppError("That file is over 5 MB. Split it into smaller files.");
  const name = file.name.toLowerCase();
  if (name.endsWith(".csv") || name.endsWith(".txt")) return parseCsv(await file.text());
  if (name.endsWith(".xlsx")) {
    const { readSheet } = await import("read-excel-file/browser");
    const sheet = await readSheet(file).catch(() => {
      throw new AppError("Couldn't read that Excel file. Save it as .xlsx or .csv and try again.");
    });
    return sheet.map((r) => r.map((v) => (v === null || v === undefined ? "" : String(v))));
  }
  throw new AppError("Choose a .csv or .xlsx file. Old .xls files need saving as .xlsx first.");
}

export const IMPORT_COLUMNS: { key: keyof ImportRow; title: string; also: string[] }[] = [
  { key: "name", title: "Name", also: ["product", "product name", "item"] },
  { key: "sku", title: "SKU", also: ["code", "product code"] },
  { key: "barcode", title: "Barcode", also: ["ean", "upc"] },
  { key: "category", title: "Category", also: [] },
  { key: "unit", title: "Unit", also: [] },
  { key: "cost", title: "Cost price", also: ["cost"] },
  { key: "price", title: "Selling price", also: ["price", "sell price"] },
  { key: "min_level", title: "Minimum level", also: ["minimum", "min level", "min stock"] },
  { key: "supplier", title: "Supplier", also: [] },
  { key: "location", title: "Location", also: [] },
  { key: "quantity", title: "Quantity", also: ["qty", "stock"] },
];

export const SAMPLE_TABLE: Cell[][] = [
  IMPORT_COLUMNS.map((c) => c.title),
  ["Capacitor 45/5 uF", "CAP-455", "5012345678900", "Capacitors", "each", 6.5, 18, 4, "Coastal Supply", "Warehouse", 12],
  ["Contactor 2 pole 40A", "CON-240", "", "Electrical", "each", 11, 32, 2, "Coastal Supply", "Van 1", 3],
];

/** Matches the header row to our columns; extra columns are ignored. */
export function toImportRows(table: string[][]): ImportRow[] {
  const filled = table.filter((r) => r.some((v) => v.trim() !== ""));
  const [header, ...body] = filled;
  if (!header || !body.length) throw new AppError("The file needs a header row and at least one product row.");
  const titles = header.map((h) => h.trim().toLowerCase().replace(/_/g, " "));
  const index = IMPORT_COLUMNS.map((c) => titles.findIndex((t) => t === c.title.toLowerCase() || t === c.key.replace("_", " ") || c.also.includes(t)));
  if (index[0] === -1) throw new AppError('The header row needs a "Name" column. Download the sample file to see the layout.');
  if (body.length > 2000) throw new AppError("Import up to 2,000 rows at a time.");
  return body.map(
    (r) => Object.fromEntries(IMPORT_COLUMNS.map((c, i) => [c.key, index[i] === -1 ? "" : (r[index[i]] ?? "").replace(/^'(?=[=+\-@])/, "").trim()])) as unknown as ImportRow,
  );
}
