// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { extractDocumentText } from "./documentTextWorker.ts";

const cellHeading = "## Cell 1 (code)\n";
const outputHeading = "\nOutput:\n";

it.each([
  {
    name: "omits the output heading when only half an emoji fits after it",
    source: "x".repeat(1_000_000 - cellHeading.length - outputHeading.length - 1),
    outputs: ["😀"],
    remainder: "\n\n[Extracted text truncated at document extraction limits.]",
  },
  {
    name: "keeps reading after a high surrogate in an output below the limit",
    source: "run()",
    outputs: ["\uD83D", "\uDE00"],
    remainder: "\nOutput:\n\uD83D\n\uDE00\n\n## Cell 2 (markdown)\nLater cell",
  },
])("$name", async ({ source, outputs, remainder }) => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-notebook-budget-"));
  try {
    const path = NodePath.join(folder, "output.ipynb");
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source,
            outputs: outputs.map((text) => ({ output_type: "stream", text })),
          },
          { cell_type: "markdown", source: "Later cell" },
        ],
      }),
    );
    const extracted = await extractDocumentText(path, ".ipynb");
    expect(extracted.slice(source.length + cellHeading.length)).toBe(remainder);
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it.each([
  {
    source: String.raw`{\rtf1\ansi Name: {\field{\*\fldinst MACROBUTTON None fill me}} {\field{\*\fldinst MACROBUTTON None caf\u233\'e9 \u1048\'3f\u1084\'3f\u1103\'3f \u21517\'3f\u21069\'3f a \{b\} c\\d}} end}`,
    expected: "Name: fill me café Имя 名前 a {b} c\\d end",
  },
  {
    source: String.raw`{\rtf1\ansi Start {\v{\field{\*\fldinst MACROBUTTON None hidden}}}{\deleted{\field{\*\fldinst MACROBUTTON None removed}}}{\field{\*\fldinst MACROBUTTON None old}{\fldrslt shown}} {\field{\fldrslt earlier}{\*\fldinst MACROBUTTON None also old}} {\field{\*\fldinst OTHER None ignored}}{\*\fldinst MACROBUTTON None not a field}end}`,
    expected: "Start shown earlier end",
  },
])("extracts only visible RTF placeholder text ($expected)", async ({ source, expected }) => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rtf-text-"));
  try {
    const path = NodePath.join(folder, "attachment.rtf");
    await NodeFSP.writeFile(path, source);
    expect(await extractDocumentText(path, ".rtf")).toBe(expected);
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});
