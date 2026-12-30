// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { PDFDocument, PDFName, PDFString } from "@cantoo/pdf-lib";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fflate from "fflate";
import sharp from "sharp";
import * as Yauzl from "yauzl";

import { extractDocumentText } from "../provider/documentTextWorker.ts";
import { mayHaveDocumentMetadata, stripDocumentMetadata } from "./documentMetadata.ts";

function buildTestPdf(): { readonly bytes: Uint8Array; readonly offsets: ReadonlyArray<number> } {
  const parts: Array<string> = ["%PDF-1.7\n"];
  const offsets: Array<number> = [];

  const pushObj = (body: string) => {
    offsets.push(Buffer.byteLength(parts.join(""), "latin1"));
    parts.push(body);
  };

  pushObj("1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Metadata 5 0 R >>\nendobj\n");
  pushObj("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
  pushObj("3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n");
  const pageStream = "BT /F1 12 Tf 72 720 Td (Hello /Author (KeepPageText)) Tj ET";
  pushObj(
    `4 0 obj\n<< /Length ${Buffer.byteLength(pageStream, "latin1")} >>\nstream\n${pageStream}\nendstream\nendobj\n`,
  );
  const xmp =
    '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>\n' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">\n' +
    '  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n' +
    '    <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">\n' +
    "      <dc:creator><rdf:Seq><rdf:li>Alice Smith</rdf:li></rdf:Seq></dc:creator>\n" +
    "      <xmp:CreatorTool>macOS Quartz PDFContext</xmp:CreatorTool>\n" +
    "    </rdf:Description>\n" +
    "  </rdf:RDF>\n" +
    "</x:xmpmeta>\n" +
    '<?xpacket end="w"?>';
  pushObj(
    `5 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${Buffer.byteLength(xmp, "latin1")} >>\nstream\n${xmp}\nendstream\nendobj\n`,
  );
  pushObj(
    "6 0 obj\n<<\n" +
      "  /Author (Alice \\(Internal\\) Smith)\n" +
      "  /Creator (macOS Quartz PDFContext)\n" +
      "  /Producer <FEFF004D00610063>\n" +
      "  /CreationDate (D:20261230100500+08'00')\n" +
      "  /ModDate (D:20261230110500+08'00')\n" +
      "  /Title (Q4 Confidential Plan)\n" +
      "  /Subject (Compensation)\n" +
      "  /Keywords (salary, private)\n" +
      ">>\nendobj\n",
  );

  const xrefOffset = Buffer.byteLength(parts.join(""), "latin1");
  parts.push(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const offset of offsets) {
    parts.push(`${String(offset).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(
    `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return { bytes: new Uint8Array(Buffer.from(parts.join(""), "latin1")), offsets };
}

function buildTestZip(files: Record<string, string>): Uint8Array {
  const localParts: Array<Buffer> = [];
  const centralParts: Array<Buffer> = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const fileName = Buffer.from(name, "utf8");
    const raw = Buffer.from(content, "utf8");
    const deflated = NodeZlib.deflateRawSync(raw);
    const crc = NodeZlib.crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0x5210, 10);
    localHeader.writeUInt16LE(0x599e, 12);
    localHeader.writeUInt32LE(crc >>> 0, 14);
    localHeader.writeUInt32LE(deflated.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(fileName.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, fileName, deflated);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0x5210, 12);
    centralHeader.writeUInt16LE(0x599e, 14);
    centralHeader.writeUInt32LE(crc >>> 0, 16);
    centralHeader.writeUInt32LE(deflated.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(fileName.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, fileName);

    offset += localHeader.length + fileName.length + deflated.length;
  }

  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, cd, eocd]));
}

async function readZipEntries(bytes: Uint8Array): Promise<Record<string, string>> {
  const zip = await new Promise<Yauzl.ZipFile>((resolve, reject) => {
    Yauzl.fromBuffer(Buffer.from(bytes), { lazyEntries: true }, (err, result) =>
      err || !result ? reject(err) : resolve(result),
    );
  });
  const result: Record<string, string> = {};
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry: Yauzl.Entry) => {
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) {
            reject(err);
            return;
          }
          const chunks: Array<Buffer> = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => {
            result[entry.fileName] = Buffer.concat(chunks).toString("utf8");
            zip.readEntry();
          });
          stream.on("error", reject);
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return result;
}

describe("documentMetadata", () => {
  it("detects supported non-image documents by header, MIME type, or extension", () => {
    expect(
      mayHaveDocumentMetadata(Buffer.from("%PDF-1.7"), "application/octet-stream", ".bin"),
    ).toBe(true);
    expect(mayHaveDocumentMetadata(new Uint8Array(12), "application/pdf", ".pdf")).toBe(true);
    expect(
      mayHaveDocumentMetadata(
        new Uint8Array(12),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".docx",
      ),
    ).toBe(true);
    expect(mayHaveDocumentMetadata(new Uint8Array(12), "image/svg+xml", ".svg")).toBe(true);
    expect(mayHaveDocumentMetadata(new Uint8Array(12), "text/plain", ".txt")).toBe(false);
  });

  it.effect("rewrites PDF via Root-reachable GC without leaking /Info, XMP, or ghost objects", () =>
    Effect.gen(function* () {
      const { bytes } = buildTestPdf();
      const stripped = yield* stripDocumentMetadata(bytes, {
        mimeType: "application/pdf",
        extension: ".pdf",
      });

      const text = Buffer.from(stripped).toString("latin1");

      // Sensitive metadata values and default pdf-lib Producer are removed
      expect(text).not.toContain("Alice");
      expect(text).not.toContain("macOS Quartz PDFContext");
      expect(text).not.toContain("FEFF004D00610063");
      expect(text).not.toContain("20261230100500");
      expect(text).not.toContain("20261230110500");
      expect(text).not.toContain("Q4 Confidential Plan");
      expect(text).not.toContain("Compensation");
      expect(text).not.toContain("salary, private");
      expect(text).not.toContain("<x:xmpmeta");
      expect(text).not.toContain("pdf-lib");

      // Rewritten PDF is valid and readable
      const reloaded = yield* Effect.promise(() =>
        PDFDocument.load(stripped, { updateMetadata: false }),
      );
      expect(reloaded.getPageCount()).toBe(1);
    }),
  );

  it.effect("rejects digitally signed PDFs fail-closed", () =>
    Effect.gen(function* () {
      const signedBytes = yield* Effect.promise(async () => {
        const doc = await PDFDocument.create({ updateMetadata: false });
        doc.addPage([200, 200]);
        const sigDict = doc.context.obj({ Type: PDFName.of("Sig") });
        const sigRef = doc.context.register(sigDict);
        doc.catalog.set(PDFName.of("DSS"), sigRef);
        return await doc.save();
      });
      const error = yield* Effect.flip(
        stripDocumentMetadata(signedBytes, {
          mimeType: "application/pdf",
          extension: ".pdf",
        }),
      );
      expect(error._tag).toBe("DocumentMetadataStripError");
      expect(error.reason).toBe("signed_pdf");
    }),
  );

  it.effect(
    "strips embedded JPEG GPS inside DOCX and repacks deterministically in western TZ",
    () =>
      Effect.gen(function* () {
        const gpsJpeg = yield* Effect.promise(() =>
          sharp({
            create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } },
          })
            .jpeg()
            .withExif({ IFD0: { Make: "SecretPhone" } })
            .toBuffer(),
        );
        expect(gpsJpeg.toString("latin1")).toContain("SecretPhone");

        const docxBytes = Fflate.zipSync({
          "docProps/core.xml": Buffer.from(
            '<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Bob</dc:creator></cp:coreProperties>',
            "utf8",
          ),
          "word/media/image1.jpg": gpsJpeg,
        });

        // @effect-diagnostics-next-line processEnvInEffect:off -- TZ override tests fflate western-timezone behavior.
        const prevTz = process.env.TZ;
        // @effect-diagnostics-next-line processEnvInEffect:off
        process.env.TZ = "America/Phoenix";
        try {
          const stripped = yield* stripDocumentMetadata(docxBytes, {
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            extension: ".docx",
          });
          const entries = yield* Effect.promise(() => readZipEntries(stripped));
          expect(entries["docProps/core.xml"]).not.toContain("Bob");
          const media = entries["word/media/image1.jpg"];
          expect(media).toBeDefined();
          expect(media).not.toContain("SecretPhone");
        } finally {
          // @effect-diagnostics-next-line processEnvInEffect:off
          if (prevTz === undefined) delete process.env.TZ;
          // @effect-diagnostics-next-line processEnvInEffect:off
          else process.env.TZ = prevTz;
        }
      }),
  );

  it.effect("rejects SVG with DOCTYPE/ENTITY and strips EXIF from embedded data:image/jpeg", () =>
    Effect.gen(function* () {
      const xxeSvg = Buffer.from(
        '<!DOCTYPE svg [<!ENTITY lol "lol">]><svg xmlns="http://www.w3.org/2000/svg"><text>&lol;</text></svg>',
        "utf8",
      );
      const err = yield* Effect.flip(
        stripDocumentMetadata(xxeSvg, { mimeType: "image/svg+xml", extension: ".svg" }),
      );
      expect(err._tag).toBe("DocumentMetadataStripError");
      expect(err.reason).toBe("unsafe_svg");

      const jpegWithExif = yield* Effect.promise(() =>
        sharp({
          create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 30, b: 40 } },
        })
          .jpeg()
          .withExif({ IFD0: { Make: "SvgSecretCam" } })
          .toBuffer(),
      );
      const svgWithDataUri = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><script>alert(1)</script><image xlink:href="data:image/jpeg;base64,${jpegWithExif.toString("base64")}" /><image href="https://evil.example/track.png" /></svg>`,
        "utf8",
      );
      const stripped = yield* stripDocumentMetadata(svgWithDataUri, {
        mimeType: "image/svg+xml",
        extension: ".svg",
      });
      const outText = Buffer.from(stripped).toString("utf8");
      expect(outText).not.toContain("<script>");
      expect(outText).not.toContain("evil.example");
      const match = /data:image\/jpeg;base64,([A-Za-z0-9+/=]+)/.exec(outText);
      expect(match).not.toBeNull();
      const decodedImg = Buffer.from(match![1]!, "base64");
      expect(decodedImg.toString("latin1")).not.toContain("SvgSecretCam");
    }),
  );

  it.effect(
    "strips OOXML core.xml and app.xml metadata while keeping valid readable archives",
    () =>
      Effect.gen(function* () {
        const docx = buildTestZip({
          "[Content_Types].xml":
            '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
          "docProps/core.xml":
            '<?xml version="1.0" encoding="UTF-8"?>' +
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">' +
            "<dc:title>Secret Roadmap</dc:title>" +
            "<dc:subject>Internal Strategy</dc:subject>" +
            "<dc:creator>Zhang San</dc:creator>" +
            "<dc:description>Confidential</dc:description>" +
            "<cp:lastModifiedBy>Li Si</cp:lastModifiedBy>" +
            '<dcterms:created xsi:type="dcterms:W3CDTF">2026-12-30T10:05:00Z</dcterms:created>' +
            '<dcterms:modified xsi:type="dcterms:W3CDTF">2026-12-30T11:05:00Z</dcterms:modified>' +
            "</cp:coreProperties>",
          "docProps/app.xml":
            '<?xml version="1.0" encoding="UTF-8"?>' +
            '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
            "<Application>Microsoft Macintosh Word</Application>" +
            "<Company>Acme Corp</Company>" +
            "<Manager>Boss Name</Manager>" +
            "<AppVersion>16.0000</AppVersion>" +
            "<Pages>1</Pages>" +
            "</Properties>",
          "word/document.xml":
            '<?xml version="1.0" encoding="UTF-8"?>' +
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
            "<w:body><w:p><w:r><w:t>Quarterly engineering summary.</w:t></w:r></w:p></w:body></w:document>",
        });

        const stripped = yield* stripDocumentMetadata(docx, {
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          extension: ".docx",
        });

        const entries = yield* Effect.promise(() => readZipEntries(stripped));
        expect(entries["docProps/core.xml"]).not.toContain("Zhang San");
        expect(entries["docProps/core.xml"]).not.toContain("Li Si");
        expect(entries["docProps/core.xml"]).not.toContain("Secret Roadmap");
        expect(entries["docProps/core.xml"]).not.toContain("Internal Strategy");
        expect(entries["docProps/core.xml"]).not.toContain("Confidential");
        expect(entries["docProps/core.xml"]).not.toContain("2026-12-30");
        expect(entries["docProps/app.xml"]).not.toContain("Microsoft Macintosh Word");
        expect(entries["docProps/app.xml"]).not.toContain("Acme Corp");
        expect(entries["docProps/app.xml"]).not.toContain("Boss Name");
        expect(entries["docProps/app.xml"]).not.toContain("16.0000");
        expect(entries["docProps/app.xml"]).toContain("<Pages>1</Pages>");

        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ooxml-strip-"));
        try {
          const tmpDocx = NodePath.join(tmpDir, "clean.docx");
          NodeFS.writeFileSync(tmpDocx, stripped);
          const extracted = yield* Effect.promise(() => extractDocumentText(tmpDocx, ".docx"));
          expect(extracted).toContain("Quarterly engineering summary.");
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("strips metadata from xlsx and pptx archives and rejects corrupt ZIP structures", () =>
    Effect.gen(function* () {
      for (const [ext, mime] of [
        [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
      ] as const) {
        const archive = buildTestZip({
          "docProps/core.xml":
            "<cp:coreProperties><dc:creator>Private User</dc:creator></cp:coreProperties>",
          "docProps/app.xml": "<Properties><Company>Secret Inc</Company></Properties>",
          "content.xml": "<root>ok</root>",
        });
        const stripped = yield* stripDocumentMetadata(archive, { mimeType: mime, extension: ext });
        const entries = yield* Effect.promise(() => readZipEntries(stripped));
        expect(entries["docProps/core.xml"]).not.toContain("Private User");
        expect(entries["docProps/app.xml"]).not.toContain("Secret Inc");
        expect(entries["content.xml"]).toBe("<root>ok</root>");
      }

      const corruptZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]);
      const failure = yield* Effect.flip(
        stripDocumentMetadata(corruptZip, {
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          extension: ".docx",
        }),
      );
      expect(failure._tag).toBe("DocumentMetadataStripError");
    }),
  );

  it.effect("strips SVG comments, metadata blocks, and editor namespace attributes", () =>
    Effect.gen(function* () {
      const svg =
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        "<!-- Created with Inkscape by /Users/alice/Desktop/logo.svg on 2026-12-30 -->\n" +
        '<svg xmlns="http://www.w3.org/2000/svg"\n' +
        '     xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"\n' +
        '     xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"\n' +
        '     xmlns:sketch="http://www.bohemiancoding.com/sketch/ns"\n' +
        '     inkscape:export-filename="/Users/alice/Desktop/secret.png"\n' +
        '     sodipodi:docname="secret-diagram.svg"\n' +
        '     data-source-path="/Users/alice/work/diagram.fig"\n' +
        '     width="100" height="100" viewBox="0 0 100 100">\n' +
        "  <metadata><rdf:RDF><dc:creator>Alice</dc:creator></rdf:RDF></metadata>\n" +
        '  <sodipodi:namedview id="namedview1" pagecolor="#ffffff" />\n' +
        '  <rect width="100" height="100" fill="#00aa88" sketch:type="MSShapeGroup" />\n' +
        "</svg>";

      const stripped = yield* stripDocumentMetadata(new TextEncoder().encode(svg), {
        mimeType: "image/svg+xml",
        extension: ".svg",
      });
      const text = new TextDecoder().decode(stripped);

      expect(text).not.toContain("<!--");
      expect(text).not.toContain("<metadata");
      expect(text).not.toContain("sodipodi:namedview");
      expect(text).not.toContain("inkscape:export-filename");
      expect(text).not.toContain("sodipodi:docname");
      expect(text).not.toContain("sketch:type");
      expect(text).not.toContain("/Users/alice");
      expect(text).not.toContain("Alice");
      expect(text).toContain('width="100" height="100" viewBox="0 0 100 100"');
      expect(text).toContain('<rect width="100" height="100" fill="#00aa88"');
    }),
  );

  it.effect("neutralizes OS-identifying CJK font fingerprints in PDF and SVG attachments", () =>
    Effect.gen(function* () {
      const pdfBytes = yield* Effect.promise(async () => {
        const doc = await PDFDocument.create({ updateMetadata: false });
        const page = doc.addPage([200, 200]);
        const descriptor = doc.context.obj({
          Type: PDFName.of("FontDescriptor"),
          FontName: PDFName.of("ABCDEF+PingFangSC-Regular"),
          FontFamily: PDFString.of("PingFang SC"),
        });
        const descriptorRef = doc.context.register(descriptor);
        const fontDict = doc.context.obj({
          Type: PDFName.of("Font"),
          Subtype: PDFName.of("Type0"),
          BaseFont: PDFName.of("ABCDEF+PingFangSC-Regular"),
          DescendantFonts: [
            doc.context.obj({
              Type: PDFName.of("Font"),
              Subtype: PDFName.of("CIDFontType2"),
              BaseFont: PDFName.of("MicrosoftYaHei-Bold"),
              FontDescriptor: descriptorRef,
            }),
          ],
        });
        const fontRef = doc.context.register(fontDict);
        const resources = doc.context.obj({
          Font: doc.context.obj({ F1: fontRef }),
        });
        page.node.set(PDFName.of("Resources"), resources);
        return await doc.save({ useObjectStreams: false });
      });

      const strippedPdf = yield* stripDocumentMetadata(pdfBytes, {
        mimeType: "application/pdf",
        extension: ".pdf",
      });
      const pdfText = Buffer.from(strippedPdf).toString("latin1");
      expect(pdfText).not.toContain("PingFang");
      expect(pdfText).not.toContain("MicrosoftYaHei");
      expect(pdfText).toContain("/ABCDEF+Sans");
      expect(pdfText).toContain("/Sans");

      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg">' +
        '<style>.a { font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", SimSun, sans-serif; } .b { font: 14px "Noto Sans CJK SC", STHeiti; }</style>' +
        '<text font-family="PingFangSC-Regular, HiraginoSansGB-W3, NotoSansCJK" style="font-family: MicrosoftYaHei, SimSun; fill: #111">Hi</text>' +
        "</svg>";
      const strippedSvg = yield* stripDocumentMetadata(new TextEncoder().encode(svg), {
        mimeType: "image/svg+xml",
        extension: ".svg",
      });
      const svgText = new TextDecoder().decode(strippedSvg);
      for (const forbidden of ["PingFang", "Hiragino", "Microsoft", "SimSun", "STHeiti", "Noto"]) {
        expect(svgText).not.toContain(forbidden);
      }
      expect(svgText).toContain("font-family: sans-serif");
      expect(svgText).toContain('font-family="sans-serif"');
      expect(svgText).toContain("font: 14px sans-serif");
    }),
  );
});
