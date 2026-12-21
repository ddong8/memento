export type OfficeKind = "docx" | "pptx" | "xlsx";

/** The formats read here; the older binary ones (doc, ppt, xls, key …) aren't. */
export function officeKind(ext: string): OfficeKind | null {
  const e = ext.toLowerCase();
  if (e === "docx" || e === "docm" || e === "dotx") return "docx";
  if (e === "pptx" || e === "pptm" || e === "potx" || e === "ppsx") return "pptx";
  if (e === "xlsx" || e === "xlsm" || e === "xltx") return "xlsx";
  return null;
}
