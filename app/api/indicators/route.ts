import { validateDocumentSelection } from "@/app/server/documents/upload-policy";
import { analyzeDocuments } from "@/app/server/rag/indicators/analyze-documents";
import { parseIndicatorOntology } from "@/app/server/rag/indicators/indicator-helper";
import type { IndicatorOntology } from "@/types/indicator-types";

export const runtime = "nodejs";

function badRequest(message: string) {
  return Response.json({ ok: false, message }, { status: 400 });
}

export async function POST(request: Request) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return badRequest("Send documents as multipart/form-data.");
  }

  const documents = form.getAll("documents");
  if (!documents.every((entry) => entry instanceof File)) {
    return badRequest("Each documents field must contain a file.");
  }
  const error = validateDocumentSelection(documents);
  if (error) return badRequest(error);

  const input = form.get("ontology");
  let ontology: IndicatorOntology | undefined;
  if (input !== null) {
    if (typeof input !== "string")
      return badRequest("Send ontology as JSON text.");
    try {
      ontology = parseIndicatorOntology(JSON.parse(input));
    } catch (error) {
      return badRequest(
        error instanceof Error ? error.message : "Invalid ontology.",
      );
    }
  }

  try {
    const result = await analyzeDocuments(documents, ontology);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    console.error("Indicator analysis failed", error);
    return Response.json(
      { ok: false, message: "Indicator analysis failed." },
      { status: 500 },
    );
  }
}
