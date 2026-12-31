import { describe, expect, it } from "vite-plus/test";
import { neutralUploadAttachmentName } from "./neutralAttachmentName";

describe("neutralUploadAttachmentName", () => {
  it("neutralizes camera roll and Chinese image names", () => {
    expect(
      neutralUploadAttachmentName({
        kind: "image",
        mimeType: "image/jpeg",
        originalName: "IMG_4821.HEIC",
        index: 1,
      }),
    ).toBe("image-01.jpg");

    expect(
      neutralUploadAttachmentName({
        kind: "image",
        mimeType: "image/png",
        originalName: "截屏2026-12-30 上午10.05.23.png",
        index: 2,
      }),
    ).toBe("image-02.png");
  });

  it("neutralizes file names and drops unsafe or non-ASCII extensions", () => {
    expect(
      neutralUploadAttachmentName({
        kind: "file",
        mimeType: "application/pdf",
        originalName: "个人合同.PDF",
        index: 1,
      }),
    ).toBe("file-01.pdf");

    expect(
      neutralUploadAttachmentName({
        kind: "file",
        mimeType: "application/octet-stream",
        originalName: "notes_without_ext",
        index: 2,
      }),
    ).toBe("file-02");

    expect(
      neutralUploadAttachmentName({
        kind: "file",
        mimeType: "application/octet-stream",
        originalName: "doc.中文",
        index: 3,
      }),
    ).toBe("file-03");
  });
});
