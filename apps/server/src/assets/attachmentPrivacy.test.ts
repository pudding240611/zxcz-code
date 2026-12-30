import { describe, expect, it } from "@effect/vitest";

import { neutralizeAttachmentFilename } from "./attachmentPrivacy.ts";

describe("neutralizeAttachmentFilename", () => {
  it("neutralizes Chinese and timestamped screenshot filenames for images", () => {
    expect(
      neutralizeAttachmentFilename({
        type: "image",
        mimeType: "image/png",
        fileName: "截屏2026-12-30 上午10.05.23.png",
      }),
    ).toBe("image-01.png");

    expect(
      neutralizeAttachmentFilename({
        type: "image",
        mimeType: "image/png",
        fileName: "Screenshot 2026-12-30 at 10.05.00 AM.png",
        index: 2,
      }),
    ).toBe("image-02.png");

    expect(
      neutralizeAttachmentFilename({
        type: "image",
        mimeType: "image/heic",
        fileName: "IMG_20261230_100523.HEIC",
        index: 12,
      }),
    ).toBe("image-12.heic");

    expect(
      neutralizeAttachmentFilename({
        type: "image",
        mimeType: "image/jpeg",
        fileName: "/Users/alice/Desktop/财务报表-机密.JPEG",
        index: 3,
      }),
    ).toBe("image-03.jpg");
  });

  it("neutralizes document and generic file names while preserving safe lowercase extensions", () => {
    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "application/pdf",
        fileName: "2026年度薪酬方案_终稿.PDF",
      }),
    ).toBe("file-01.pdf");

    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileName: "客户合同-张三-20261230.DOCX",
        index: 2,
      }),
    ).toBe("document-02.docx");

    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        fileName: "Q4营收明细.xlsx",
      }),
    ).toBe("document-01.xlsx");

    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        fileName: "内部汇报.pptx",
      }),
    ).toBe("document-01.pptx");
  });

  it("forces .svg for MIME-identified SVG files and falls back safely for unsafe extensions", () => {
    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "image/svg+xml",
        fileName: "架构图",
      }),
    ).toBe("file-01.svg");

    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "image/svg+xml",
        fileName: "diagram.bin",
      }),
    ).toBe("file-01.svg");

    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "application/octet-stream",
        fileName: "secret.part",
      }),
    ).toBe("file-01.bin");

    expect(
      neutralizeAttachmentFilename({
        type: "file",
        mimeType: "application/pdf",
        fileName: "untitled",
      }),
    ).toBe("file-01.pdf");
  });
});
